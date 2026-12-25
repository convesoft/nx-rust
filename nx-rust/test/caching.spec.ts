import type { TargetConfiguration } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { junitPlace, separateReports } from "../src/graph/outputs";
import { listsPackage } from "../src/graph/plugin-package";
import {
  expectStatus,
  FileChanges,
  FixtureGraph,
  FixtureName,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  loadsCompiledPlugin,
  pnpmLockfile,
  testEnvironment,
  withoutColours,
} from "./harness";

// Check the cache and setup behavior that
// the graph shows: which targets are cached, their inputs and outputs, and
// the warnings of graph creation. cache-keys.spec.ts checks the keys
// themselves with Nx's hasher.

const pluginVersion: string = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf8"),
).version;

const cached = ["build", "check", "lint", "test", "fmt-check"];
const uncached = [
  "fmt",
  "bench",
  "run",
  "nx-release-publish",
  "lockfile",
  "audit",
  "deny",
  "update",
];

/** The dependency of a cached target on the lockfile task of the workspace in `root`. */
function lockfileDependency(root: string) {
  return { projects: [`directory:${root}`], target: "lockfile" };
}

/** The inputs of a target that are files or named inputs, written as strings. */
function fileInputs(target: TargetConfiguration): string[] {
  return (target.inputs ?? []).filter((input): input is string => typeof input === "string");
}

/** The input objects of one kind. */
function inputsOf(target: TargetConfiguration, kind: string): unknown[] {
  return (target.inputs ?? []).filter((input) => typeof input === "object" && kind in input);
}

/** Every target of every project, as `project:target`. */
function everyTarget(graph: FixtureGraph): [string, TargetConfiguration][] {
  return Object.entries(graph.projects).flatMap(([name, project]) =>
    Object.entries(project.targets ?? {}).map(
      ([target, configuration]): [string, TargetConfiguration] => [
        `${name}:${target}`,
        configuration,
      ],
    ),
  );
}

/**
 * Checks, for each target of the graph with the artifact input, that the
 * input, run in the fixture copy as Nx runs it, prints the artifact
 * directory that the target's outputs and metadata name: what cargo reports
 * when the task is hashed agrees with what graph creation named. The input needs the compiled plugin.
 */
function expectArtifactInputAgrees(
  workspace: FixtureWorkspace,
  graph: FixtureGraph,
  env: Record<string, string> = {},
): void {
  if (!loadsCompiledPlugin()) {
    return;
  }
  let checked = 0;
  for (const [task, target] of everyTarget(graph)) {
    const command = (target.inputs ?? []).flatMap((input) =>
      typeof input === "object" &&
      "runtime" in input &&
      input.runtime.includes("print-artifact-folders")
        ? [input.runtime]
        : [],
    )[0];
    if (command === undefined) {
      continue;
    }
    const run = spawnSync("sh", ["-c", command], {
      cwd: workspace.root,
      env: testEnvironment(env),
      encoding: "utf8",
    });
    const directory = /^artifacts (.+)$/m.exec(run.stdout)?.[1];
    expect({ task, directory }).toEqual({
      task,
      directory: target.metadata.cargo.artifactDirectory,
    });
    for (const output of target.outputs ?? []) {
      expect({ task, output: output.startsWith(`{workspaceRoot}/${directory}/{options.`) }).toEqual(
        {
          task,
          output: true,
        },
      );
    }
    checked += 1;
  }
  expect(checked).toBeGreaterThan(0);
}

describe("caching", () => {
  it(
    "caches build, check, lint, test, fmt-check and the workspace's doc, and no other target",
    async () => {
      const graph = await loadFixtureGraph("crate-shapes", { files: { "rust/deny.toml": "" } });

      for (const [task, target] of everyTarget(graph)) {
        const name = task.split(":")[1];
        expect({ task, cache: target.cache }).toEqual({
          task,
          cache: cached.includes(name) || name === "doc",
        });
        expect(uncached.includes(name) || cached.includes(name) || name === "doc").toBe(true);
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "declares cache inputs on a member crate",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace");
      const { api } = graph.projects;

      // The workspace's root manifest, whose fields the crate inherits,
      // reaches the crates that depend on it through the named input.
      expect(api.namedInputs).toEqual({
        default: ["{projectRoot}/**/*", "{workspaceRoot}/rust/Cargo.toml"],
      });
      // Files of these names in each folder above the crate.
      const above = (...names: string[]) =>
        ["rust/crates", "rust", ""].flatMap((folder) =>
          names.map((name) => `{workspaceRoot}/${folder === "" ? "" : `${folder}/`}${name}`),
        );
      const shared = [
        "default",
        "^default",
        ...above("rust-toolchain.toml", "rust-toolchain", ".cargo/config.toml", ".cargo/config"),
        // The other members' manifests, under the workspace-build strategy.
        ...["codegen", "model", "testkit"].map(
          (crate) => `{workspaceRoot}/rust/crates/${crate}/Cargo.toml`,
        ),
      ];
      const files: Record<string, string[]> = {
        build: shared,
        check: shared,
        test: shared,
        lint: [...shared, ...above("clippy.toml", ".clippy.toml")],
        "fmt-check": [...shared, ...above("rustfmt.toml", ".rustfmt.toml")],
        fmt: [...shared, ...above("rustfmt.toml", ".rustfmt.toml")],
      };
      for (const [name, expected] of Object.entries(files)) {
        expect({ name, files: fileInputs(api.targets[name]).sort() }).toEqual({
          name,
          files: [...expected].sort(),
        });
      }

      // Every member's digest from the workspace's lockfile task, on which
      // the target depends, under the workspace-build strategy, and no
      // Cargo.lock as a file. The metadata names the
      // crate's own member and says that the post-check compares every
      // member's, which the lockfile task's metadata names once.
      for (const name of ["build", "check", "lint", "test"]) {
        expect(inputsOf(api.targets[name], "dependentTasksOutputFiles")).toEqual([
          { dependentTasksOutputFiles: ".nx/workspace-data/nx-rust/lockfile/rust/*.digest" },
        ]);
        expect(api.targets[name].dependsOn).toEqual([lockfileDependency("rust")]);
        expect({ name, metadata: api.targets[name].metadata?.cargo }).toEqual({
          name,
          metadata: expect.objectContaining({
            digests: [{ name: "api", version: "0.1.0" }],
            everyDigest: true,
          }),
        });
      }
      expect(graph.projects.rust.targets.lockfile.metadata?.cargo.members).toEqual(
        ["api", "codegen", "model", "testkit"].map((crate) => ({ name: crate, version: "0.1.0" })),
      );
      for (const name of ["fmt-check", "fmt"]) {
        expect(inputsOf(api.targets[name], "dependentTasksOutputFiles")).toEqual([]);
        expect(api.targets[name].dependsOn).toBeUndefined();
      }
      for (const name of Object.keys(files)) {
        expect({ name, inputs: JSON.stringify(api.targets[name].inputs) }).not.toEqual({
          name,
          inputs: expect.stringContaining("Cargo.lock"),
        });
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-INPUT-FILES
  it(
    "includes a linked path dependency under ..config in lockfile inputs and the crate key",
    async () => {
      const workspace = FixtureWorkspace.create("vendored-crate", {
        "nx.json": (text = "") => text.replace('"vendor/**"', '"vendor/**", "..config/**"'),
      });
      try {
        const folder = join(workspace.root, "..config");
        const link = join(workspace.root, "vendor/lexer");
        renameSync(link, folder);
        symlinkSync(folder, link);
        const tasks = ["rust:lockfile", "lib:check"];
        const before = await workspace.hashTasks(tasks);
        appendFileSync(join(folder, "Cargo.toml"), "\n# changed\n");
        const after = await workspace.hashTasks(tasks);
        for (const task of tasks) {
          expect({ task, hash: after[task].value }).not.toEqual({ task, hash: before[task].value });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  describe("where Nx hands a workspace's root manifest to no entry of the plugin", () => {
    /** Replaces the plugin's entries with one entry per argument, each naming the plugin under test. */
    const entries =
      (...given: object[]) =>
      (nxJson: string | undefined) => {
        const config = JSON.parse(nxJson ?? "{}");
        const [first] = config.plugins;
        const plugin = typeof first === "string" ? first : first.plugin;
        return JSON.stringify({ ...config, plugins: given.map((entry) => ({ plugin, ...entry })) });
      };
    const warning =
      'nx-rust: Nx hands the root manifest rust/Cargo.toml of the Cargo workspace in rust to no entry of @convesoft/nx-rust, so the workspace has no project and no lockfile task, which keys its crates\' cached targets on their locked dependencies. The build, check, lint and test targets of its crates therefore run uncached; fmt-check stays cached. To cache them, let Nx hand rust/Cargo.toml to the plugin: remove what keeps it out, such as the "include" or "exclude" of the plugin\'s entry in nx.json, .gitignore or .nxignore.';

    it(
      "leaves the crates' targets that would read a digest uncached, with Cargo.lock as an input for nx affected, and warns",
      async () => {
        const graph = await loadFixtureGraph("subfolder-workspace", {
          files: { "nx.json": entries({ exclude: ["rust/Cargo.toml"] }) },
        });
        const { api } = graph.projects;

        expect(graph.projects.rust).toBeUndefined();
        for (const name of ["build", "check", "lint", "test"]) {
          expect({ name, cache: api.targets[name].cache }).toEqual({ name, cache: false });
          expect(api.targets[name].dependsOn).toBeUndefined();
          expect(api.targets[name].metadata?.cargo.uncached).toMatch(
            /^its Cargo workspace has no lockfile task, because Nx hands the workspace's root manifest rust\/Cargo.toml to no entry of the plugin/,
          );
          expect(inputsOf(api.targets[name], "fileset")).toEqual([
            { fileset: "{workspaceRoot}/rust/Cargo.lock", includeIgnored: true },
          ]);
          expect(inputsOf(api.targets[name], "dependentTasksOutputFiles")).toEqual([]);
        }
        expect(api.targets["fmt-check"].cache).toBe(true);
        expect(api.metadata.cargo.warnings).toEqual([warning]);
      },
      HARNESS_TIMEOUT,
    );
  });

  it(
    "names the digest folder of a workspace at the repository root and of one nested below it in one segment each",
    async () => {
      const graph = await loadFixtureGraph("two-workspaces");

      expect(graph.projects["cargo-workspace"].targets.lockfile.outputs).toEqual([
        "{workspaceRoot}/.nx/workspace-data/nx-rust/lockfile/%2E",
      ]);
      expect(graph.projects.app.targets.build.dependsOn).toEqual([lockfileDependency(".")]);
      expect(graph.projects.tools.targets.lockfile.outputs).toEqual([
        "{workspaceRoot}/.nx/workspace-data/nx-rust/lockfile/tools",
      ]);
      // The root crate of tools depends on its own project's lockfile task.
      expect(graph.projects.tools.targets.test.dependsOn).toEqual([lockfileDependency("tools")]);
      expect(graph.projects.scaffold.targets.test.dependsOn).toEqual([lockfileDependency("tools")]);
    },
    HARNESS_TIMEOUT,
  );

  describe("under the workspace-build strategy", () => {
    /** A member without dependencies in `folder`. */
    const member = (folder: string): FileChanges => ({
      [`${folder}/Cargo.toml`]: '[package]\nname = "other"\nversion = "0.1.0"\nedition = "2024"\n',
      [`${folder}/src/lib.rs`]: "",
    });
    const digestTargets = ["build", "check", "lint", "test"];

    it.each<[string, FixtureName, FileChanges, string[], Record<string, string[]>]>([
      [
        "behind another member's path dependency without a project",
        "vendored-crate",
        member("rust/crates/other"),
        ["{workspaceRoot}/vendor/parser/**/*", "{workspaceRoot}/vendor/lexer/**/*"],
        // lib holds them in its named input, and app and the workspace's
        // doc through their edges to lib.
        { other: digestTargets, lib: [], app: [], rust: [] },
      ],
      [
        "that a redirection puts in place of other members' registry dependencies",
        "patched-workspaces",
        {},
        [
          "{workspaceRoot}/third_party/fork/**/*",
          "{workspaceRoot}/shared/crates/types/**/*",
          "{workspaceRoot}/shared/Cargo.toml",
        ],
        // plain has no registry dependency; api may use fork, which has no
        // project, so its named input holds it, and uses types through an
        // edge. model, which the redirection names too, is a member.
        { plain: digestTargets, api: [] },
      ],
    ])(
      "gives the targets that read digests the folders of the path crates outside the workspace %s, once each, and no other target",
      async (_case, fixture, files, folders, holding) => {
        const graph = await loadFixtureGraph(fixture, { files });

        for (const [project, targets] of Object.entries(holding)) {
          for (const [name, target] of Object.entries(graph.projects[project].targets)) {
            const inputs = fileInputs(target);
            const held = folders.filter((folder) => inputs.includes(folder));
            expect({ project, name, held }).toEqual({
              project,
              name,
              held: targets.includes(name) ? folders : [],
            });
            expect({ project, name, repeated: inputs.length - new Set(inputs).size }).toEqual({
              project,
              name,
              repeated: 0,
            });
          }
        }
      },
      HARNESS_TIMEOUT,
    );
  });

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "warns the whole workspace once about an ignored fork, including members without registry dependencies",
    async () => {
      const workspace = FixtureWorkspace.create("patched-workspaces", {
        ".gitignore": (text) => `${text}third_party/\n`,
      });
      try {
        const { graph, output } = await workspace.graphWithOutput();
        const { api, plain, rust, types, viaw } = graph.projects;
        const warnings = api.metadata.cargo.warnings;
        expect(warnings).toEqual([
          expect.stringContaining(
            'a member of the Cargo workspace in rust may use, through a [patch], [replace] or paths entry, "fork" in third_party/fork',
          ),
        ]);
        for (const project of [plain, rust, viaw]) {
          expect(project.metadata.cargo.warnings).toEqual(warnings);
        }
        expect(types.metadata.cargo.warnings).toBeUndefined();
        expect(withoutColours(output).split(warnings[0])).toHaveLength(2);
        expect(api.namedInputs.default).not.toContain("{workspaceRoot}/third_party/fork/**/*");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  describe("with a path dependency whose files Nx cannot see", () => {
    const ignored: FileChanges = { ".gitignore": (text) => `${text ?? ""}vendor/\n` };
    const outside: FileChanges = {
      "rust/crates/lib/Cargo.toml": (manifest) =>
        manifest.replace(
          /\[dependencies\][^[]*/,
          '[dependencies]\nfar = { path = "../../../../far" }\n',
        ),
      "../far/Cargo.toml": '[package]\nname = "far"\nversion = "0.1.0"\nedition = "2024"\n',
      "../far/src/lib.rs": "",
    };

    it(
      "warns when the graph is created, naming the crate and the dependency, and gives no fileset for it",
      async () => {
        for (const [files, reason, folder, remedy] of [
          [
            ignored,
            ".gitignore or .nxignore leaves it out",
            "vendor/parser",
            "Stop ignoring vendor/parser, or add a command whose output changes with its files to runtimeInputs in [workspace.metadata.nx] of rust/Cargo.toml.",
          ],
          [
            outside,
            "it lies outside the repository",
            "/far",
            "Move the crate into the repository, or add a command whose output changes with its files to runtimeInputs in [workspace.metadata.nx] of rust/Cargo.toml.",
          ],
        ] as const) {
          const workspace = FixtureWorkspace.create("vendored-crate", files);
          try {
            const graph = await workspace.graph();
            const warnings: string[] = graph.projects.lib.metadata.cargo.warnings;
            expect(warnings).toEqual(
              expect.arrayContaining([
                expect.stringMatching(
                  new RegExp(
                    `a member of the Cargo workspace in rust depends by path on "(parser|far)" in \\S*${folder}\\. Nx cannot see its files because ${reason.replace(/[.]/g, "\\.")}`,
                  ),
                ),
              ]),
            );
            expect(graph.projects.lib.namedInputs.default).toEqual(
              expect.not.arrayContaining([expect.stringContaining(folder)]),
            );
            expect(fileInputs(graph.projects.rust.targets.lockfile)).not.toContainEqual(
              expect.stringContaining("{workspaceRoot}/../"),
            );
            expect(graph.projects.app.metadata.cargo.warnings).toEqual(warnings);
            expect(graph.projects.rust.metadata.cargo.warnings).toEqual(warnings);

            const { status, output } = await workspace.nx(["show", "projects"]);
            expectStatus({ status, output }, 0);
            expect(withoutColours(output)).toContain(warnings[0]);
            expect(warnings.find((warning) => warning.includes("depends by path on"))).toContain(
              remedy,
            );
          } finally {
            workspace.remove();
          }
        }
      },
      HARNESS_TIMEOUT,
    );
  });

  describe("outputs", () => {
    // @mara verifies REQ-CACHE-OUTPUTS
    it(
      "name the final artifacts of build for the task's triple and profile, and the doc folder",
      async () => {
        const graph = await loadFixtureGraph("crate-shapes", {
          files: {
            "rust/crates/core/Cargo.toml": (manifest) =>
              `${manifest}\n[lib]\ncrate-type = ["cdylib", "staticlib", "rlib"]\n`,
          },
        });
        const folder =
          "{workspaceRoot}/rust/target/{options.targetTriple ?? .}/{options.profile ?? debug}";

        expect(graph.projects.cli.targets.build.outputs).toEqual([
          `${folder}/cli`,
          `${folder}/cli.wasm`,
        ]);
        expect([...graph.projects.server.targets.build.outputs].sort()).toEqual([
          `${folder}/migrate`,
          `${folder}/migrate.wasm`,
          `${folder}/server`,
          `${folder}/server.wasm`,
        ]);
        expect(graph.projects["core-lib"].targets.build.outputs).toEqual([
          `${folder}/libcore_lib.so`,
          `${folder}/libcore_lib.dylib`,
          `${folder}/core_lib.wasm`,
          `${folder}/libcore_lib.a`,
        ]);
        // An rlib is Cargo's own.
        expect(graph.projects.internal.targets.build.outputs).toEqual([]);
        expect(graph.projects.rust.targets.doc.outputs).toEqual([
          "{workspaceRoot}/rust/target/{options.targetTriple ?? .}/doc",
        ]);
        // The lockfile task's output is its digest folder, which no
        // build writes (caching.spec.ts checks it above).
        const others = everyTarget(graph).filter(
          ([task]) =>
            !task.endsWith(":build") && !task.endsWith(":doc") && !task.endsWith(":lockfile"),
        );
        expect(others.length).toBeGreaterThan(0);
        for (const [task, target] of others) {
          expect({ task, outputs: target.outputs }).toEqual({ task, outputs: [] });
        }
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-CACHE-OUTPUTS
    // @mara verifies ADR-RESULTS-ONLY-CACHE
    it(
      "never name a path inside a build directory apart from the artifact directory",
      async () => {
        const graph = await loadFixtureGraph("crate-shapes", {
          files: {
            "rust/.cargo/config.toml":
              '[build]\nbuild-dir = "{cargo-cache-home}/build/{workspace-path-hash}"\n',
          },
        });

        for (const [task, target] of everyTarget(graph)) {
          if (task.endsWith(":lockfile")) {
            continue;
          }
          for (const output of target.outputs ?? []) {
            expect({ task, output }).toEqual({
              task,
              output: expect.stringMatching(/^\{workspaceRoot\}\/rust\/target\/\{options/),
            });
            expect(output).not.toMatch(/\/(deps|build|incremental|\.fingerprint)\//);
          }
        }
      },
      HARNESS_TIMEOUT,
    );

    it.each<[string, FileChanges, Record<string, string>, string]>([
      ["CARGO_TARGET_DIR", {}, { CARGO_TARGET_DIR: "../moved" }, "moved"],
      [
        "a configuration at the repository root",
        { ".cargo/config.toml": '[build]\ntarget-dir = "shared/target"\n' },
        {},
        "shared/target",
      ],
    ])(
      "give build and doc an artifact input that prints the directory that their outputs name, with %s",
      async (_case, files, env, directory) => {
        const workspace = FixtureWorkspace.create("crate-shapes", files);
        try {
          const graph = await workspace.graph(env);
          expect(graph.projects.cli.targets.build.metadata.cargo.artifactDirectory).toBe(directory);
          expect(graph.projects.rust.targets.doc.metadata.cargo.artifactDirectory).toBe(directory);
          // Targets whose outputs do not depend on the directory record none.
          expect(graph.projects.cli.targets.test.metadata.cargo.artifactDirectory).toBeUndefined();
          expectArtifactInputAgrees(workspace, graph, env);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TEST-REPORTS
    // @mara verifies REQ-CACHE-OUTPUTS
    it(
      "name the crate's JUnit report for a test that nextest runs, and none outside the repository",
      async () => {
        const workspace = FixtureWorkspace.create("subfolder-workspace", {
          "rust/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\ntestRunner = "nextest"\n`,
        });
        try {
          const inside = (await workspace.graph()).projects.api.targets.test;
          expect(inside).toMatchObject({
            outputs: ["{workspaceRoot}/rust/target/nx-rust/{options.junitFolder}/api.xml"],
            options: { junitFolder: "junit" },
            configurations: {
              "all-features": { junitFolder: "junit/configurations/all-features" },
            },
          });

          const target = join(workspace.root, "..", "target-outside");
          const outside = (await workspace.graph({ CARGO_TARGET_DIR: target })).projects.api.targets
            .test;
          expect(outside).toMatchObject({ cache: true, outputs: [] });
          expect(outside.metadata.cargo.junitRoot).toMatch(/^\/.*\/target-outside\/nx-rust$/);
        } finally {
          workspace.remove();
        }
        // Crates of two workspaces can have one name, so a shared directory separates them.
        const shared = { inside: true, path: "target", shared: true } as const;
        expect(junitPlace(shared, ".")).toEqual({ root: "target/nx-rust", folder: "junit" });
        expect(junitPlace(shared, "tools")?.folder).toBe("junit/tools");
        expect(junitPlace(shared, "a/configurations/ci")?.folder).toBe(
          "junit/a/configurations%/ci",
        );
        expect(junitPlace(shared, "Configurations%")?.folder).toBe("junit/Configurations%%");
        expect(junitPlace(shared, "my-configurations")?.folder).toBe("junit/my-configurations");
        // The file system may ignore case.
        expect(
          separateReports({
            options: { junitFolder: "junit" },
            configurations: { CI: {}, ci: {}, Release: {} },
          }).configurations,
        ).toEqual({
          CI: { junitFolder: "junit/configurations/%43%49" },
          ci: { junitFolder: "junit/configurations/ci" },
          Release: { junitFolder: "junit/configurations/Release" },
        });
        // Neither a glob pattern nor two folders, and no two names give one folder.
        expect(
          separateReports({
            options: { junitFolder: "junit" },
            configurations: { "a/b": {}, "a*": { test: "it" }, "a%2f": {}, "..": {}, "a=b": {} },
          }).configurations,
        ).toEqual({
          "a/b": { junitFolder: "junit/configurations/a%2fb" },
          "a*": { test: "it", junitFolder: "junit/configurations/a%2a" },
          "a%2f": { junitFolder: "junit/configurations/a%252f" },
          "..": { junitFolder: "junit/configurations/%2e%2e" },
          "a=b": { junitFolder: "junit/configurations/a%3db" },
        });
      },
      HARNESS_TIMEOUT,
    );

    it(
      "leave build and doc uncached, and say so, when the artifact directory lies outside the repository",
      async () => {
        const workspace = FixtureWorkspace.create("subfolder-workspace");
        try {
          const env = { CARGO_TARGET_DIR: join(workspace.root, "..", "target-outside") };
          const graph = await workspace.graph(env);
          const { api, rust } = graph.projects;

          expect(api.targets.build).toMatchObject({ cache: false, outputs: [] });
          expect(rust.targets.doc).toMatchObject({ cache: false, outputs: [] });
          // The executor reads why, to fail a task that the configuration caches anyway.
          for (const target of [api.targets.build, rust.targets.doc]) {
            expect(target.metadata.cargo.uncached).toMatch(/artifact directory lies outside/);
          }
          expect(api.targets.check.metadata.cargo.uncached).toBeUndefined();
          // An artifact directory outside names no folder for the executor to compare.
          expect(api.targets.build.metadata.cargo.artifactDirectory).toBeUndefined();
          for (const name of ["check", "lint", "test", "fmt-check"]) {
            expect(api.targets[name].cache).toBe(true);
          }
          const [warning] = api.metadata.cargo.warnings;
          expect(warning).toMatch(
            /artifact directory of the Cargo workspace in rust is .*target-outside, outside the repository/,
          );
          expect(rust.metadata.cargo.warnings).toEqual([warning]);
          const { output } = await workspace.nx(["show", "projects"], env);
          expect(withoutColours(output)).toContain(warning);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    // How the executor uses what graph creation found about the triples is
    // checked in real runs in artifact-folders.spec.ts and caching-runs.spec.ts.
    // @mara verifies REQ-CACHE-OUTPUTS
    it.each<[string, FileChanges, Record<string, string>, string[]]>([
      [
        "a list in Cargo's configuration",
        {
          "rust/.cargo/config.toml":
            '[build]\ntarget = ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]\n',
        },
        {},
        ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"],
      ],
      [
        "CARGO_BUILD_TARGET in the graph's environment, over a string",
        { "rust/.cargo/config.toml": '[build]\ntarget = "x86_64-unknown-linux-gnu"\n' },
        { CARGO_BUILD_TARGET: "aarch64-unknown-linux-gnu" },
        ["aarch64-unknown-linux-gnu"],
      ],
    ])(
      "name the folder of each triple that %s picks in the outputs of build and doc, behind the targetTriple option",
      async (_case, files, env, triples) => {
        const graph = await loadFixtureGraph("crate-shapes", { files, env });
        const { cli, rust } = graph.projects;
        const folders = triples.map(
          (triple) => `{workspaceRoot}/rust/target/{options.targetTriple ?? ${triple}}`,
        );

        expect(cli.targets.build).toMatchObject({
          cache: true,
          outputs: folders.flatMap((folder) => [
            `${folder}/{options.profile ?? debug}/cli`,
            `${folder}/{options.profile ?? debug}/cli.wasm`,
          ]),
        });
        expect(rust.targets.doc).toMatchObject({
          cache: true,
          outputs: folders.map((folder) => `${folder}/doc`),
        });
      },
      HARNESS_TIMEOUT,
    );

    it(
      "leave build and doc uncached, and say so, where Cargo's configuration picks a triple whose folder the plugin cannot name",
      async () => {
        const graph = await loadFixtureGraph("crate-shapes", {
          files: { "rust/.cargo/config.toml": '[build]\ntarget = "host-tuple"\n' },
        });
        const { cli, rust } = graph.projects;
        for (const target of [cli.targets.build, rust.targets.doc]) {
          expect(target).toMatchObject({ cache: false, outputs: [] });
        }
        for (const name of ["check", "lint", "test", "fmt-check"]) {
          expect(cli.targets[name].cache).toBe(true);
        }
        // The warning names the cause and says how to cache the targets.
        const [warning] = cli.metadata.cargo.warnings;
        expect(warning).toContain(
          'build.target in rust/.cargo/config.toml picks the target triple "host-tuple"',
        );
        expect(warning).toContain(
          "To cache them, give the triple as the targetTriple option in the options of their target tables, in the crate's or the workspace's Cargo metadata",
        );

        // A triple in the crate's table names the folder again.
        const named = await loadFixtureGraph("crate-shapes", {
          files: {
            "rust/.cargo/config.toml": '[build]\ntarget = "host-tuple"\n',
            "rust/crates/cli/Cargo.toml": (manifest) =>
              `${manifest}\n[package.metadata.nx.targets.build.options]\ntargetTriple = "x86_64-unknown-linux-gnu"\n`,
          },
        });
        expect(named.projects.cli.targets.build).toMatchObject({
          cache: true,
          options: { targetTriple: "x86_64-unknown-linux-gnu" },
          outputs: [
            "{workspaceRoot}/rust/target/{options.targetTriple}/{options.profile ?? debug}/cli",
            "{workspaceRoot}/rust/target/{options.targetTriple}/{options.profile ?? debug}/cli.wasm",
          ],
        });
        expect(named.projects["core-lib"].targets.build.cache).toBe(false);
      },
      HARNESS_TIMEOUT,
    );

    // Cargo reports the directory as each workspace spells it: here
    // `<repo>/target` or `<repo>/deep/target` for the root workspace, and for
    // `tools` `<repo>/tools/../target`, the link `<repo>/tools/target`, which
    // leads to a folder that no build has created yet, or
    // `<repo>/tools/link/../target`, where `link` leads to `deep/child`, so
    // that the system reaches `deep/target`, not `tools/target`.
    it.each<[string, FileChanges, { links?: Record<string, string>; folders?: string[] }, string]>([
      [
        "a configuration at the repository root sets",
        { ".cargo/config.toml": '[build]\ntarget-dir = "target"\n' },
        {},
        "target",
      ],
    ])(
      "leave doc uncached, and say so, when two workspaces share one artifact directory that %s",
      async (_case, files, { links = {}, folders = [] }, rootDirectory) => {
        const workspace = FixtureWorkspace.create("two-workspaces", files);
        try {
          for (const folder of folders) {
            mkdirSync(join(workspace.root, folder), { recursive: true });
          }
          for (const [link, target] of Object.entries(links)) {
            symlinkSync(target, join(workspace.root, link));
          }
          const graph = await workspace.graph();

          const others = {
            "cargo-workspace": "the Cargo workspace in tools",
            tools: "the Cargo workspace at the repository root",
          };
          for (const [project, other] of Object.entries(others)) {
            expect(graph.projects[project].targets.doc).toMatchObject({
              cache: false,
              outputs: [],
            });
            // Both name the folder that the system reaches (nxr-5gzr0n).
            expect(graph.projects[project].metadata.cargo.warnings).toEqual([
              expect.stringContaining(`shares Cargo's artifact directory ${rootDirectory} with `),
            ]);
            expect(graph.projects[project].metadata.cargo.warnings[0]).toContain(` with ${other}.`);
          }
          expect(graph.projects.scaffold.targets.build).toMatchObject({
            cache: true,
            outputs: [],
          });
          const folder = `{workspaceRoot}/${rootDirectory}/{options.targetTriple ?? .}/{options.profile ?? debug}`;
          expect(graph.projects.app.targets.build.outputs).toEqual([
            `${folder}/app`,
            `${folder}/app.wasm`,
          ]);
          // Where cargo writes the binary of tools, whichever way its
          // configuration spells the directory.
          expect(graph.projects.tools.targets.build).toMatchObject({
            cache: true,
            outputs: [`${folder}/tools`, `${folder}/tools.wasm`],
          });
          expect(graph.projects.app.targets.test.cache).toBe(true);
          expectArtifactInputAgrees(workspace, graph);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  });

  describe("the plugin's version", () => {
    it(
      "goes into the option pluginVersion of every target where Nx has no node for the package",
      async () => {
        const graph = await loadFixtureGraph("crate-shapes", { files: { "rust/deny.toml": "" } });

        for (const [task, target] of everyTarget(graph)) {
          expect({ task, version: target.options.pluginVersion }).toEqual({
            task,
            version: pluginVersion,
          });
        }
      },
      HARNESS_TIMEOUT,
    );

    // A root package.json and a pnpm lockfile that lists the plugin, which
    // Nx's JS plugin turns into npm nodes.
    const installed: FileChanges = {
      "package.json": JSON.stringify({
        name: "repo",
        private: true,
        devDependencies: { "@convesoft/nx-rust": pluginVersion, "left-pad": "1.3.0" },
      }),
      "pnpm-lock.yaml": pnpmLockfile(pluginVersion),
      // Nx refuses a pnpm lockfile without the file that pnpm's install writes.
      "node_modules/.modules.yaml": "{}\n",
    };

    it(
      "is the plugin's npm node where the JS lockfile lists the package",
      async () => {
        const graph = await loadFixtureGraph("subfolder-workspace", { files: installed });

        for (const [task, target] of everyTarget(graph)) {
          expect({ task, version: target.options.pluginVersion }).toEqual({
            task,
            version: undefined,
          });
        }
        // The uncached lockfile, audit and update too, for nx affected.
        for (const [task, target] of everyTarget(graph)) {
          expect({ task, plugin: inputsOf(target, "externalDependencies") }).toEqual({
            task,
            plugin: [{ externalDependencies: ["@convesoft/nx-rust"] }],
          });
        }
        expect(graph.externalNodes).toHaveProperty(["npm:@convesoft/nx-rust"]);
      },
      HARNESS_TIMEOUT,
    );

    it.each<[string, FileChanges]>([
      [
        "Nx's lockfile analysis is off",
        {
          ...installed,
          "nx.json": (text) =>
            JSON.stringify({
              ...JSON.parse(text),
              pluginsConfig: { "@nx/js": { analyzeLockfile: false } },
            }),
        },
      ],
    ])(
      "is the option pluginVersion where %s",
      async (_case, files) => {
        const graph = await loadFixtureGraph("subfolder-workspace", { files });

        expect(graph.projects.api.targets.test.options.pluginVersion).toBe(pluginVersion);
        for (const [task, target] of everyTarget(graph)) {
          expect({ task, plugin: inputsOf(target, "externalDependencies") }).toEqual({
            task,
            plugin: [{ externalDependencies: [] }],
          });
        }
      },
      HARNESS_TIMEOUT,
    );

    it("is read from each kind of lockfile that lists the package with a registry version", () => {
      const name = "@convesoft/nx-rust";
      expect(listsPackage("pnpm-lock.yaml", pnpmLockfile("1.2.3"), name)).toBe(true);
      expect(
        listsPackage("pnpm-lock.yaml", "packages:\n  /@convesoft/nx-rust@1.2.3:\n", name),
      ).toBe(true);
      expect(
        listsPackage("pnpm-lock.yaml", "packages:\n  /@convesoft/nx-rust/1.2.3:\n", name),
      ).toBe(true);
      expect(
        listsPackage(
          "pnpm-lock.yaml",
          "importers:\n  .:\n    devDependencies:\n      '@convesoft/nx-rust':\n        specifier: link:../nx-rust\n        version: link:../nx-rust\n",
          name,
        ),
      ).toBe(false);
      expect(
        listsPackage(
          "package-lock.json",
          JSON.stringify({ packages: { "node_modules/@convesoft/nx-rust": { version: "1.2.3" } } }),
          name,
        ),
      ).toBe(true);
      expect(
        listsPackage(
          "package-lock.json",
          JSON.stringify({
            packages: { "node_modules/@convesoft/nx-rust": { resolved: "nx-rust", link: true } },
          }),
          name,
        ),
      ).toBe(false);
      expect(
        listsPackage(
          "package-lock.json",
          JSON.stringify({ packages: { "node_modules/a/node_modules/@convesoft/nx-rust": {} } }),
          name,
        ),
      ).toBe(false);
      expect(
        listsPackage("yarn.lock", '"@convesoft/nx-rust@^1.2.3":\n  version "1.2.3"\n', name),
      ).toBe(true);
      expect(listsPackage("yarn.lock", '"@convesoft/nx-rust@npm:1.2.3":\n', name)).toBe(true);
      expect(listsPackage("yarn.lock", '"@convesoft/nx-rust@workspace:nx-rust":\n', name)).toBe(
        false,
      );
      expect(
        listsPackage("bun.lock", '"@convesoft/nx-rust": ["@convesoft/nx-rust@1.2.3"]', name),
      ).toBe(false);
    });
  });
});
