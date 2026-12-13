import type { TargetConfiguration } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { noConfiguredTools } from "../src/cargo/configured-tools";
import { type Input, toolchainCommand, variablesEnd } from "../src/graph/inputs";
import { recordedProbe } from "../src/graph/script-input";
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

/** The names of the `env` inputs of a target. */
function envInputs(target: TargetConfiguration): string[] {
  return (target.inputs ?? []).flatMap((input) =>
    typeof input === "object" && "env" in input ? [input.env] : [],
  );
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

  it(
    "asks the compiler that Cargo's configuration names by a path with a space and a quote, in the toolchain input",
    async () => {
      // A compiler that prints what rustc prints and a line of its own.
      const compiler = "tools/a b/it's rustc";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        [compiler]: '#!/bin/sh\nrustc "$@" && echo "nx-rust-test: the named compiler"\n',
        "rust/.cargo/config.toml": `[build]\nrustc = ${JSON.stringify(join("..", compiler))}\n`,
      });
      try {
        chmodSync(join(workspace.root, compiler), 0o755);
        const graph = await workspace.graph();

        for (const name of ["build", "test"]) {
          const printed = inputsOf(graph.projects.api.targets[name], "runtime").map(
            (input) =>
              spawnSync("sh", ["-c", (input as { runtime: string }).runtime], {
                cwd: workspace.root,
                env: testEnvironment(),
                encoding: "utf8",
              }).stdout,
          );
          expect({ name, printed }).toEqual({
            name,
            printed: expect.arrayContaining([
              expect.stringContaining("nx-rust-test: the named compiler"),
            ]),
          });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "keeps what the toolchain command prints where no setting names a compiler or a rustdoc, before the end line of its variables",
    () => {
      // The command before RUSTC, CARGO_BUILD_RUSTC and build.rustc counted.
      // Nx keys a runtime input on what it prints.
      const before =
        "{ cd './rust' && RUSTUP_AUTO_INSTALL=0 rustc -Vv 2>/dev/null || od -An -N16 -tx1 /dev/urandom; }; env | grep -E '^CARGO_(PROFILE|TARGET)_' | grep -v '^CARGO_TARGET_DIR=' | LC_ALL=C sort; true";
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      try {
        for (const env of [{}, { CARGO_PROFILE_DEV_DEBUG: "0" }]) {
          const output = (command: string) =>
            spawnSync("sh", ["-c", command], {
              cwd: workspace.root,
              env: testEnvironment(env),
              encoding: "utf8",
            }).stdout;
          const printed = output(before);
          expect(printed).toMatch(/^release: /m);
          for (const rustdoc of [false, true]) {
            // The end line of the variables, which nxr-aqgka5 added, follows them.
            expect(output(toolchainCommand("rust", noConfiguredTools, rustdoc))).toBe(
              `${printed}${variablesEnd}\n`,
            );
          }
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "gives bench and run the inputs of the targets that compile, so that nx affected selects them, with Cargo.lock in place of the digest and without the artifact input",
    async () => {
      const graph = await loadFixtureGraph("crate-shapes");

      for (const [project, name] of [
        ["perf", "bench"],
        ["cli", "run"],
      ]) {
        const target = graph.projects[project].targets[name];
        const digest = {
          dependentTasksOutputFiles: ".nx/workspace-data/nx-rust/lockfile/rust/*.digest",
        };
        expect(target.cache).toBe(false);
        expect(target.dependsOn).toBeUndefined();
        // Each target records its own completion of the same probes.
        const comparable = (input: Input) =>
          typeof input !== "string" && "runtime" in input
            ? { runtime: recordedProbe(input.runtime)?.command ?? input.runtime }
            : input;
        expect(target.inputs?.map(comparable)).toEqual(
          graph.projects[project].targets.build.inputs
            ?.map(comparable)
            .flatMap((input) =>
              JSON.stringify(input) === JSON.stringify(digest)
                ? [{ fileset: "{workspaceRoot}/rust/Cargo.lock", includeIgnored: true }]
                : JSON.stringify(input) === JSON.stringify({ env: "NX_RUST_RUN_ID" }) ||
                    JSON.stringify(input).includes("print-artifact-folders.js")
                  ? []
                  : [input],
            ),
        );
        expect(envInputs(target)).toContain("CARGO_BUILD_WARNINGS");
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "gives the lockfile task its inputs and its digest folder as output, and doc every member's digest",
    async () => {
      const graph = await loadFixtureGraph("cross-workspace-path");
      const { backend, shared } = graph.projects;

      // server, in backend, depends by path on model, a member of shared.
      expect(backend.targets.lockfile).toMatchObject({
        executor: "@convesoft/nx-rust:lockfile",
        cache: false,
        inputs: [
          { fileset: "{workspaceRoot}/backend/Cargo.lock", includeIgnored: true },
          "{workspaceRoot}/backend/Cargo.toml",
          "{workspaceRoot}/backend/crates/server/Cargo.toml",
          "{workspaceRoot}/shared/crates/model/Cargo.toml",
          ...["backend", ""].flatMap((folder) =>
            ["rust-toolchain.toml", "rust-toolchain", ".cargo/config.toml", ".cargo/config"].map(
              (file) => `{workspaceRoot}/${folder === "" ? "" : `${folder}/`}${file}`,
            ),
          ),
          { externalDependencies: [] },
        ],
        outputs: ["{workspaceRoot}/.nx/workspace-data/nx-rust/lockfile/backend"],
        metadata: {
          cargo: { target: "lockfile", members: [{ name: "server", version: "0.1.0" }] },
        },
      });
      expect(backend.targets.lockfile.dependsOn).toBeUndefined();
      expect(shared.targets.doc).toMatchObject({
        dependsOn: [lockfileDependency("shared")],
        metadata: { cargo: { digests: [], everyDigest: true } },
      });
      expect(inputsOf(shared.targets.doc, "dependentTasksOutputFiles")).toEqual([
        { dependentTasksOutputFiles: ".nx/workspace-data/nx-rust/lockfile/shared/*.digest" },
      ]);
      // model's own targets read the digests of its home workspace.
      expect(inputsOf(graph.projects.model.targets.test, "dependentTasksOutputFiles")).toEqual([
        { dependentTasksOutputFiles: ".nx/workspace-data/nx-rust/lockfile/shared/*.digest" },
      ]);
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

    // The first report of the entry without the root manifest starts in
    // rust/crates/cli, the shallowest manifest it receives, while the tasks
    // run cargo in rust/ (nxr-xrfd50).
    describe.each<[string, FileChanges, Record<string, string>, string]>([
      [
        "a member's Cargo configuration sets",
        { "rust/crates/cli/.cargo/config.toml": '[build]\ntarget-dir = "member-target"\n' },
        {},
        "rust/target",
      ],
      [
        "a relative CARGO_TARGET_DIR gives",
        {},
        { CARGO_TARGET_DIR: "env-target" },
        "rust/env-target",
      ],
    ])(
      "where %s another artifact directory in the folder of the first manifest that an entry receives",
      (_case, files, env, directory) => {
        it(
          "reads the directory of the workspace root where no entry receives the root manifest",
          async () => {
            const graph = await loadFixtureGraph("crate-shapes", {
              files: {
                ...files,
                ".gitignore": "",
                "nx.json": entries({ exclude: ["rust/Cargo.toml"] }),
              },
              env,
            });

            // The one directory that Nx would read, named by its warning.
            expect(graph.projects.cli.metadata.cargo.warnings).toEqual([
              expect.stringContaining(
                `nx-rust: ${directory}, Cargo's build and artifact directory of the Cargo workspace in rust, lies inside the repository`,
              ),
              warning,
            ]);
            expect(graph.cargoCalls.map((call) => call.cwd)).toEqual(["rust/crates/cli", "rust"]);
          },
          HARNESS_TIMEOUT,
        );
      },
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

  it(
    "leaves the workspace's Cargo.lock out of the files of the crate at the workspace root",
    async () => {
      const graph = await loadFixtureGraph("standalone-crate");

      expect(graph.projects.xtask.namedInputs).toEqual({
        default: ["{projectRoot}/**/*", "!{projectRoot}/Cargo.lock"],
      });
      // It reaches the crate's targets only through the crate's digest.
      expect(inputsOf(graph.projects.xtask.targets.test, "fileset")).toEqual([]);
      expect(inputsOf(graph.projects.xtask.targets.test, "dependentTasksOutputFiles")).toEqual([
        {
          dependentTasksOutputFiles: ".nx/workspace-data/nx-rust/lockfile/tools%2Fxtask/*.digest",
        },
      ]);
      // The root manifest is among the crate's files.
      expect(fileInputs(graph.projects.xtask.targets.test)).not.toContain(
        "{workspaceRoot}/tools/xtask/Cargo.toml",
      );
      expect(graph.projects.rust.namedInputs).toEqual({
        default: ["{projectRoot}/**/*", "!{projectRoot}/Cargo.lock"],
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "gives a crate the folders of the path dependencies without a project that it reaches",
    async () => {
      const graph = await loadFixtureGraph("vendored-crate");

      // lib reaches parser directly and lexer through it.
      expect(graph.projects.lib.namedInputs).toEqual({
        default: [
          "{projectRoot}/**/*",
          "{workspaceRoot}/rust/Cargo.toml",
          "{workspaceRoot}/vendor/parser/**/*",
          "{workspaceRoot}/vendor/lexer/**/*",
        ],
      });
      // app reaches them through lib, whose input it hashes with ^default.
      expect(graph.projects.app.namedInputs).toEqual({
        default: ["{projectRoot}/**/*", "{workspaceRoot}/rust/Cargo.toml"],
      });
      expect(graph.projects.lib.metadata.cargo.warnings).toBeUndefined();
    },
    HARNESS_TIMEOUT,
  );

  it(
    "gives a member the folders of the redirected crates it may use without an edge",
    async () => {
      const graph = await loadFixtureGraph("patched-workspaces");
      const fork = "{workspaceRoot}/third_party/fork/**/*";
      const model = "{workspaceRoot}/rust/crates/model/**/*";

      // fork has no project: like a path dependency without one, in the named input.
      for (const member of ["api", "viaw", "util", "harness", "model"]) {
        expect({ member, named: graph.projects[member].namedInputs.default }).toEqual({
          member,
          named: expect.arrayContaining([fork]),
        });
      }
      // util may use model, which reaches util, so util has no edge to it.
      expect(fileInputs(graph.projects.util.targets.test)).toContain(model);
      expect(fileInputs(graph.projects.api.targets.test)).not.toContain(model);
      // plain has no registry or git dependency.
      expect(graph.projects.plain.namedInputs).toEqual({
        default: ["{projectRoot}/**/*", "{workspaceRoot}/rust/Cargo.toml"],
      });
      expect(fileInputs(graph.projects.plain.targets.test)).not.toContain(model);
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
        "of another workspace that another member depends on, with that workspace's root manifest",
        "cross-workspace-path",
        member("backend/crates/other"),
        ["{workspaceRoot}/shared/crates/model/**/*", "{workspaceRoot}/shared/Cargo.toml"],
        // server has an edge to model, and the workspace's doc one to server.
        { other: digestTargets, server: [], backend: [] },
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

    it(
      "is printed by init",
      async () => {
        const workspace = FixtureWorkspace.create("vendored-crate", ignored, { "nx.json": "{}\n" });
        try {
          const { status, output } = await workspace.nx(["g", "@convesoft/nx-rust:init"]);

          expectStatus({ status, output }, 0);
          expect(withoutColours(output)).toMatch(
            /a member of the Cargo workspace in rust depends by path on "parser" in vendor\/parser\. Nx cannot see its files/,
          );
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  });

  // @mara verifies REQ-CACHE-OUTPUTS
  // @mara verifies ADR-RESULTS-ONLY-CACHE
  describe("outputs", () => {
    // @mara verifies REQ-DIAGNOSTICS
    it(
      "names crates under ..config relative to the repository in a shared output warning",
      async () => {
        const workspace = FixtureWorkspace.create("shared-executables");
        try {
          renameSync(join(workspace.root, "rust"), join(workspace.root, "..config"));
          const { alpha } = (await workspace.graph()).projects;
          expect(alpha.metadata.cargo.warnings).toContainEqual(
            expect.stringContaining(
              "alpha in ..config/crates/alpha and beta in ..config/crates/beta",
            ),
          );
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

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
      [
        "a build directory from a template",
        {
          "rust/.cargo/config.toml":
            '[build]\nbuild-dir = "{cargo-cache-home}/build/{workspace-path-hash}"\n',
        },
        {},
        "rust/target",
      ],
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
    it.each<[string, FileChanges, Record<string, string>, string[]]>([
      [
        "a string in Cargo's configuration",
        { "rust/.cargo/config.toml": '[build]\ntarget = "x86_64-unknown-linux-gnu"\n' },
        {},
        ["x86_64-unknown-linux-gnu"],
      ],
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
        // Its folder once in the outputs.
        "a list in Cargo's configuration that names one triple twice",
        {
          "rust/.cargo/config.toml":
            '[build]\ntarget = ["x86_64-unknown-linux-gnu", "x86_64-unknown-linux-gnu"]\n',
        },
        {},
        ["x86_64-unknown-linux-gnu"],
      ],
      [
        "CARGO_BUILD_TARGET in the graph's environment, over a string",
        { "rust/.cargo/config.toml": '[build]\ntarget = "x86_64-unknown-linux-gnu"\n' },
        { CARGO_BUILD_TARGET: "aarch64-unknown-linux-gnu" },
        ["aarch64-unknown-linux-gnu"],
      ],
      [
        "CARGO_BUILD_TARGET in the graph's environment, beside a list",
        { "rust/.cargo/config.toml": '[build]\ntarget = ["x86_64-unknown-linux-gnu"]\n' },
        { CARGO_BUILD_TARGET: "aarch64-unknown-linux-gnu" },
        ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"],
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
      "name no folder in the outputs of build and doc for an empty list of triples, unless a run names a triple",
      async () => {
        const graph = await loadFixtureGraph("crate-shapes", {
          files: { "rust/.cargo/config.toml": "[build]\ntarget = []\n" },
        });
        const { cli, rust } = graph.projects;

        expect(cli.targets.build).toMatchObject({
          cache: true,
          outputs: [
            "{workspaceRoot}/rust/target/{options.targetTriple}/{options.profile ?? debug}/cli",
            "{workspaceRoot}/rust/target/{options.targetTriple}/{options.profile ?? debug}/cli.wasm",
          ],
        });
        expect(rust.targets.doc.outputs).toEqual([
          "{workspaceRoot}/rust/target/{options.targetTriple}/doc",
        ]);
        expect(cli.targets.build.metadata.cargo.triples).toEqual([]);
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

    it.each([
      [
        "only a configuration names, which a run need not select",
        '\n[package.metadata.nx.targets.build.configurations.explicit]\ntargetTriple = "x86_64-unknown-linux-gnu"\n',
      ],
      [
        "the options name and a configuration clears",
        '\n[package.metadata.nx.targets.build.options]\ntargetTriple = "x86_64-unknown-linux-gnu"\n[package.metadata.nx.targets.build.configurations.plain]\ntargetTriple = ""\n',
      ],
    ])(
      "leave build uncached where Cargo's configuration picks a triple that the plugin cannot name and %s",
      async (_case, table) => {
        const graph = await loadFixtureGraph("crate-shapes", {
          files: {
            "rust/.cargo/config.toml": '[build]\ntarget = "host-tuple"\n',
            "rust/crates/cli/Cargo.toml": (manifest) => `${manifest}${table}`,
          },
        });

        expect(graph.projects.cli.targets.build).toMatchObject({ cache: false, outputs: [] });
        expect(graph.projects.cli.targets.build.metadata.cargo.uncached).toMatch(
          /build.target in rust\/.cargo\/config.toml picks the target triple "host-tuple"/,
        );
      },
      HARNESS_TIMEOUT,
    );

    // Cargo reports the directory as each workspace spells it: here
    // `<repo>/target` or `<repo>/deep/target` for the root workspace, and for
    // `tools` `<repo>/tools/../target`, the link `<repo>/tools/target`, which
    // leads to a folder that no build has created yet, or
    // `<repo>/tools/link/../target`, where `link` leads to `deep/child`, so
    // that the system reaches `deep/target`, not `tools/target`.
    const throughLink = {
      ".cargo/config.toml": '[build]\ntarget-dir = "deep/target"\n',
      "tools/.cargo/config.toml": '[build]\ntarget-dir = "link/../target"\n',
    };
    it.each<[string, FileChanges, { links?: Record<string, string>; folders?: string[] }, string]>([
      [
        "a configuration at the repository root sets",
        { ".cargo/config.toml": '[build]\ntarget-dir = "target"\n' },
        {},
        "target",
      ],
      [
        "one workspace's configuration reaches through ..",
        { "tools/.cargo/config.toml": '[build]\ntarget-dir = "../target"\n' },
        {},
        "target",
      ],
      [
        "one workspace reaches through a symbolic link",
        {},
        { links: { "tools/target": "../target" } },
        "target",
      ],
      [
        "one workspace reaches through .. after a symbolic link",
        throughLink,
        { links: { "tools/link": "../deep/child" }, folders: ["deep/child", "deep/target"] },
        "deep/target",
      ],
      [
        "one workspace reaches through .. after a symbolic link, before the directory exists",
        throughLink,
        { links: { "tools/link": "../deep/child" }, folders: ["deep/child"] },
        "deep/target",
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

    // The physical path decides where the directory lies, whatever the path
    // that cargo reports says (nxr-5gzr0n). The fixture copy lies in "repo"
    // inside a temporary folder, so "../outside" lies next to the repository.
    it(
      "leave build and doc uncached, and say so, when a symbolic link inside the repository leads the artifact directory outside",
      async () => {
        const workspace = FixtureWorkspace.create("two-workspaces", {
          // No ignore file covers tools/out, which leads outside the
          // repository and so draws no warning about an unignored directory.
          "tools/.cargo/config.toml": '[build]\ntarget-dir = "out"\n',
        });
        try {
          symlinkSync("../../outside/target", join(workspace.root, "tools", "out"));
          const graph = await workspace.graph();
          const { tools, scaffold } = graph.projects;
          const outside = join(dirname(workspace.root), "outside", "target");

          expect(tools.targets.build).toMatchObject({ cache: false, outputs: [] });
          expect(tools.targets.doc).toMatchObject({ cache: false, outputs: [] });
          expect(tools.targets.build.metadata.cargo.uncached).toMatch(
            /artifact directory lies outside/,
          );
          expect(tools.targets.test.cache).toBe(true);
          const warning = `nx-rust: Cargo's artifact directory of the Cargo workspace in tools is ${outside}, outside the repository, where Nx cannot store files.`;
          expect(tools.metadata.cargo.warnings).toEqual([expect.stringContaining(warning)]);
          expect(scaffold.metadata.cargo.warnings).toEqual(tools.metadata.cargo.warnings);
          expect(graph.projects.app.targets.build.cache).toBe(true);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    it(
      "name the folder inside the repository that a symbolic link outside it leads the artifact directory to",
      async () => {
        const workspace = FixtureWorkspace.create("two-workspaces", {
          "tools/.cargo/config.toml": '[build]\ntarget-dir = "../../outside-link"\n',
        });
        try {
          symlinkSync(
            join(workspace.root, "inside", "target"),
            join(dirname(workspace.root), "outside-link"),
          );
          const graph = await workspace.graph();
          const { tools } = graph.projects;

          expect(tools.targets.build).toMatchObject({
            cache: true,
            outputs: [
              "{workspaceRoot}/inside/target/{options.targetTriple ?? .}/{options.profile ?? debug}/tools",
              "{workspaceRoot}/inside/target/{options.targetTriple ?? .}/{options.profile ?? debug}/tools.wasm",
            ],
          });
          expect(tools.targets.doc).toMatchObject({
            cache: true,
            outputs: ["{workspaceRoot}/inside/target/{options.targetTriple ?? .}/doc"],
          });
          expect(tools.metadata.cargo.warnings).toBeUndefined();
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
      [
        "the lockfile is ignored",
        { ...installed, ".gitignore": (text) => `${text}pnpm-lock.yaml\n` },
      ],
      [
        "the lockfile lists another package only",
        { ...installed, "pnpm-lock.yaml": pnpmLockfile(null) },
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
