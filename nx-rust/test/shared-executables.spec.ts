import { execFileSync } from "node:child_process";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CargoPackage } from "../src/cargo/metadata";
import { sharedArtifactNames } from "../src/graph/artifact-names";
import type { ReportedWorkspace } from "../src/graph/discovery";
import {
  expectStatus,
  FileChanges,
  FixtureGraph,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  pluginPackage,
  runNx,
  taskCalls,
  withoutColours,
  workspaceArgs,
} from "./harness";

// Tests for crates whose final artifacts share
// a file name in one artifact directory,
// with a real cargo and real Nx. In shared-executables, alpha and beta of the
// rust/ workspace both have a binary called cli, alpha with an integration
// test that runs CARGO_BIN_EXE_cli, gamma a binary of its own name, and the
// standalone crate tools a binary called cli in an artifact directory of its
// own, until a configuration at the repository root gives both workspaces one.

/** The warning about alpha and beta in shared-executables as it is. */
const alphaAndBeta =
  "nx-rust: the crates alpha in rust/crates/alpha and beta in rust/crates/beta put executables called cli into Cargo's artifact directory rust/target, where cargo keeps the file of the crate that it wrote last, so that a cached build of one crate could hold another crate's file. The build targets of alpha and beta run uncached, and so does the test target of alpha, whose integration tests or benches run that executable; their other targets stay cached. To cache them, give one of the binaries another name, with the name key of its [[bin]] table in Cargo.toml.";

/** A configuration at the repository root that gives both workspaces the artifact directory `target`. */
const oneArtifactDirectory: FileChanges = {
  ".cargo/config.toml": '[build]\ntarget-dir = "target"\n',
};

/** beta's binary under the name beta, so that only alpha and tools share a name. */
const betaRenamed: FileChanges = {
  "rust/crates/beta/src/bin/cli.rs": null,
  "rust/crates/beta/src/bin/beta.rs": 'fn main() {\n    println!("beta");\n}\n',
};

/** The warning about alpha and tools, whose artifact directories `where` describes. */
const alphaAndTools = (where: string) =>
  `nx-rust: the crates alpha in rust/crates/alpha and tools in tools put executables called cli into ${where} cargo keeps the file of the crate that it wrote last, so that a cached build of one crate could hold another crate's file. The build targets of alpha and tools run uncached, and so does the test target of alpha, whose integration tests or benches run that executable; their other targets stay cached. To cache them, give one of the binaries another name, with the name key of its [[bin]] table in Cargo.toml, or give each Cargo workspace an artifact directory of its own, none inside another, with build.target-dir in its .cargo/config.toml.`;

/**
 * What the warning about artifact directories that lie one inside the other
 * adds, and that about one directory of two workspaces does not.
 */
const firstBuildCanFail =
  'A first build, while these directories do not exist yet, can fail in cargo with "No such file or directory"; run the command again.';

/** Two entries of the plugin in nx.json, one for rust/ and one for tools/. */
function entries(toolsPlugin?: string): FileChanges {
  return {
    "nx.json": (text) => {
      const config = JSON.parse(text ?? "{}");
      const [entry] = config.plugins;
      const plugin = typeof entry === "string" ? entry : entry.plugin;
      config.plugins = [
        { plugin, include: ["rust/**"] },
        { plugin: toolsPlugin ?? plugin, include: ["tools/**"] },
      ];
      return JSON.stringify(config);
    },
  };
}

const twoEntries = entries();

/** Install a separate copy of the compiled plugin for tools/. */
function installAlias(workspace: FixtureWorkspace): void {
  cpSync(pluginPackage(), join(workspace.root, "node_modules", "rust-alias"), { recursive: true });
}

/** alpha's manifest with its binary called alpha. */
const alphaRenamed = `[package]\nname = "alpha"\nversion = "0.1.0"\nedition = "2024"\n\n[[bin]]\nname = "alpha"\npath = "src/main.rs"\n`;

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

function restored(output: string, task: string): boolean {
  return new RegExp(`nx run ${task}\\s+${hit}`).test(output);
}

/** The warnings that graph creation recorded for a project. */
function warningsOf(graph: FixtureGraph, project: string): unknown[] {
  const cargo = graph.projects[project].metadata?.cargo as { warnings?: unknown[] } | undefined;
  return cargo?.warnings ?? [];
}

/** How many times `text` occurs in `output`. */
function occurrences(output: string, text: string): number {
  return output.split(text).length - 1;
}

/** The cargo calls of tasks since the last {@link nx}, as their arguments, sorted. */
function calls(workspace: FixtureWorkspace): string[] {
  return taskCalls(workspace)
    .map((call) => call.args.join(" "))
    .sort();
}

/** Runs Nx after forgetting the logged cargo calls. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args);
}

/**
 * The plugin's `cargo build` of a group of crates of one workspace, which
 * selects the whole workspace under workspace-build, in a
 * stage of the artifact directory `artifact`.
 */
const buildIn = (artifact: string): string => workspaceArgs("build", [], false, artifact).join(" ");
const build = buildIn("{workspaceRoot}/rust/target");

/** What the executable at `path`, relative to the workspace root, prints. */
function prints(workspace: FixtureWorkspace, path: string): string {
  return execFileSync(join(workspace.root, path), { encoding: "utf8" }).trim();
}

describe("crates whose artifacts share a file name in one artifact directory", () => {
  it(
    "leave both builds and the test that runs the executable uncached, with a warning that names the crates and the file, while their other targets and the other crates stay cached",
    async () => {
      const graph = await loadFixtureGraph("shared-executables");
      const { alpha, beta, gamma, tools } = graph.projects;

      for (const project of [alpha, beta]) {
        expect(project.targets?.build).toMatchObject({ cache: false, outputs: [] });
        for (const name of ["check", "lint", "fmt-check"]) {
          expect({ name, cache: project.targets?.[name].cache }).toEqual({ name, cache: true });
        }
      }
      expect(alpha.targets?.build.metadata?.cargo.uncached).toBe(
        "files that its build writes can lie at the paths of files that other crates write, in the same artifact directory or in one inside the other, where cargo keeps the file that it wrote last, so that a stored result could hold another crate's file: cli, which beta in rust/crates/beta writes too",
      );
      expect(beta.targets?.build.metadata?.cargo.uncached).toMatch(
        /: cli, which alpha in rust\/crates\/alpha writes too$/,
      );
      // alpha's integration test runs the file that beta's build replaces.
      expect(alpha.targets?.test.cache).toBe(false);
      expect(alpha.targets?.test.metadata?.cargo.uncached).toBe(
        "its integration tests or benches run its executables as CARGO_BIN_EXE_<name>, which can lie at the paths of files that other crates write, in the same artifact directory or in one inside the other, so that the tests could run another crate's executable: cli, which beta in rust/crates/beta writes too",
      );
      expect(beta.targets?.test.cache).toBe(true);
      // The test still waits for the build, uncached as both are (ADR-TEST-AFTER-BUILD).
      expect(alpha.targets?.test.dependsOn).toContainEqual({ target: "build" });
      expect(alpha.targets?.test.metadata?.cargo.waitsForBuild).toBe(true);

      expect(warningsOf(graph, "alpha")).toEqual([alphaAndBeta]);
      expect(warningsOf(graph, "beta")).toEqual([alphaAndBeta]);
      expect(gamma.targets?.build).toMatchObject({
        cache: true,
        outputs: [
          "{workspaceRoot}/rust/target/{options.targetTriple ?? .}/{options.profile ?? debug}/gamma",
          "{workspaceRoot}/rust/target/{options.targetTriple ?? .}/{options.profile ?? debug}/gamma.wasm",
        ],
      });
      // tools writes its cli into an artifact directory of its own.
      expect(tools.targets?.build.cache).toBe(true);
      expect(warningsOf(graph, "gamma")).toEqual([]);
      expect(warningsOf(graph, "tools")).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it.each([["with plugin isolation", "true"]])(
    "leave the builds of crates that two entries of the plugin receive uncached where their workspaces have one artifact directory, print the warning once, and leave doc uncached too, %s",
    async (_case, isolation) => {
      const workspace = FixtureWorkspace.create(
        "shared-executables",
        twoEntries,
        oneArtifactDirectory,
        betaRenamed,
      );
      try {
        const { graph, output } = await workspace.graphWithOutput({
          NX_ISOLATE_PLUGINS: isolation,
          NX_DAEMON: "false",
        });
        const { alpha, beta, gamma, rust, tools } = graph.projects;
        const warning = alphaAndTools("Cargo's artifact directory target, where");

        for (const project of [alpha, tools]) {
          expect(project.targets?.build).toMatchObject({ cache: false, outputs: [] });
        }
        expect(alpha.targets?.test.cache).toBe(false);
        // Each entry reaches the same verdict, with the same warning, printed once.
        expect(warningsOf(graph, "alpha")).toContain(warning);
        expect(warningsOf(graph, "tools")).toContain(warning);
        expect(occurrences(withoutColours(output), warning)).toBe(1);
        for (const project of [beta, gamma]) {
          expect(project.targets?.build.cache).toBe(true);
        }
        // A restored doc folder of one would delete the other's pages.
        for (const project of [rust, tools]) {
          expect(project.targets?.doc).toMatchObject({ cache: false, outputs: [] });
        }
        expect(warningsOf(graph, "rust")).toEqual([
          expect.stringContaining(
            "nx-rust: the Cargo workspace in rust shares Cargo's artifact directory target with the Cargo workspace in tools.",
          ),
        ]);
        // Commands that create one directory together do not make each other
        // fail, so its warning does not say that they can.
        for (const project of ["rust", "tools"]) {
          expect({ project, warnings: warningsOf(graph, project) }).toEqual({
            project,
            warnings: expect.not.arrayContaining([expect.stringContaining(firstBuildCanFail)]),
          });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // Two library crates added to the rust/ workspace; graph creation reads
  // their reports only, so they compile nothing.
  const libraries = (left: string, right: string, sources: FileChanges = {}): FileChanges => ({
    "rust/crates/left/Cargo.toml": `[package]\nname = "left"\nversion = "0.1.0"\nedition = "2024"\n\n${left}\n`,
    "rust/crates/left/src/lib.rs": "",
    "rust/crates/right/Cargo.toml": `[package]\nname = "right"\nversion = "0.1.0"\nedition = "2024"\n\n${right}\n`,
    "rust/crates/right/src/lib.rs": "",
    ...sources,
  });
  const lib = (name: string, types: string) => `[lib]\nname = "${name}"\ncrate-type = [${types}]`;

  // All 9 artifact-name collision rules checked directly on sharedArtifactNames;
  // two representative cases below verify the Cargo metadata -> Nx graph boundary.
  it.each<
    [
      string,
      { name: string; folder: string; targets: { name: string; kind: string[] }[] }[],
      string[],
      string | undefined,
    ]
  >([
    [
      "two cdylib files",
      [
        {
          name: "left",
          folder: "rust/crates/left",
          targets: [{ name: "shared", kind: ["cdylib"] }],
        },
        {
          name: "right",
          folder: "rust/crates/right",
          targets: [{ name: "shared", kind: ["cdylib", "rlib"] }],
        },
      ],
      ["left", "right"],
      "the crates left in rust/crates/left and right in rust/crates/right put library files called libshared.so, libshared.dylib on macOS into Cargo's artifact directory rust/target, where cargo keeps the file of the crate that it wrote last, so that a cached build of one crate could hold another crate's file. The build targets of left and right run uncached; their other targets stay cached. To cache them, give one of the libraries another name, with the name key of its [lib] table in Cargo.toml.",
    ],
    [
      "a cdylib file whose name a package name with - gives, and one that [lib] gives",
      [
        {
          name: "left",
          folder: "rust/crates/left",
          targets: [{ name: "my_addon", kind: ["cdylib"] }],
        },
        {
          name: "my-addon",
          folder: "rust/crates/right",
          targets: [{ name: "my-addon", kind: ["cdylib"] }],
        },
      ],
      ["left", "my-addon"],
      "put library files called libmy_addon.so, libmy_addon.dylib on macOS into",
    ],
    [
      "binaries whose names differ in case only",
      [
        { name: "alpha", folder: "rust/crates/alpha", targets: [{ name: "cli", kind: ["bin"] }] },
        { name: "beta", folder: "rust/crates/beta", targets: [{ name: "Cli", kind: ["bin"] }] },
      ],
      ["alpha", "beta"],
      "put executables called Cli and cli, which a file system that ignores case, as macOS's does by default, takes for one file, into Cargo's artifact directory rust/target",
    ],
    [
      "a cdylib and an rlib, whose files differ",
      [
        {
          name: "left",
          folder: "rust/crates/left",
          targets: [{ name: "shared", kind: ["cdylib"] }],
        },
        {
          name: "right",
          folder: "rust/crates/right",
          targets: [{ name: "shared", kind: ["rlib"] }],
        },
      ],
      [],
      undefined,
    ],
  ])("classify artifact collisions directly for %s", (_case, crates, uncached, warning) => {
    const repo = "/repo";
    const packages = crates.map((crate): CargoPackage => ({
      id: `path+file://${repo}/${crate.folder}#${crate.name}@0.1.0`,
      name: crate.name,
      version: "0.1.0",
      manifest_path: `${repo}/${crate.folder}/Cargo.toml`,
      targets: crate.targets.map((target) => ({
        ...target,
        crate_types: target.kind,
        src_path: `${repo}/${crate.folder}/src/lib.rs`,
      })),
      dependencies: [],
      features: {},
      metadata: null,
    }));
    const workspace = {
      manifest: `${repo}/rust/Cargo.toml`,
      report: {
        packages,
        workspace_members: packages.map((pkg) => pkg.id),
        workspace_default_members: packages.map((pkg) => pkg.id),
        workspace_root: `${repo}/rust`,
        target_directory: `${repo}/rust/target`,
      },
    } as unknown as ReportedWorkspace;
    const result = sharedArtifactNames([workspace], new Map(), () => "rust/target", repo);
    const uncachedNames = packages
      .filter((pkg) => result.build.has(pkg.manifest_path))
      .map((pkg) => pkg.name);
    expect(uncachedNames).toEqual(uncached);
    const messages = result.warnings.map((entry) => entry.message);
    expect(messages.filter((text) => warning !== undefined && text.includes(warning))).toEqual(
      messages,
    );
    expect(messages.length > 0).toBe(warning !== undefined);
  });

  it.each<[string, FileChanges, string[], string | undefined]>([
    [
      "two cdylib files",
      libraries(lib("shared", '"cdylib"'), lib("shared", '"cdylib", "rlib"')),
      ["left", "right"],
      "the crates left in rust/crates/left and right in rust/crates/right put library files called libshared.so, libshared.dylib on macOS into Cargo's artifact directory rust/target, where cargo keeps the file of the crate that it wrote last, so that a cached build of one crate could hold another crate's file. The build targets of left and right run uncached; their other targets stay cached. To cache them, give one of the libraries another name, with the name key of its [lib] table in Cargo.toml.",
    ],
  ])(
    "count %s",
    async (_case, files, uncached, warning) => {
      const graph = await loadFixtureGraph("shared-executables", {
        files: { ...betaRenamed, ...files },
      });
      const crates = ["alpha", "beta", "gamma", "left", "right", "my-addon"].filter(
        (name) => graph.projects[name] !== undefined,
      );

      expect(crates.filter((name) => graph.projects[name].targets?.build.cache === false)).toEqual(
        uncached,
      );
      // Every warning of these crates is the one of the row, and there is
      // one exactly where the row expects it.
      const warnings = crates.flatMap((name) => warningsOf(graph, name) as string[]);
      expect(warnings.filter((text) => warning !== undefined && text.includes(warning))).toEqual(
        warnings,
      );
      expect(warnings.length > 0).toBe(warning !== undefined);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "run both builds in every run and restore neither, while the other crate's build is restored, and a test that waits for its build runs both each time",
    async () => {
      const workspace = FixtureWorkspace.create("shared-executables");
      try {
        const first = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(first, 0);
        // Graph creation prints the warning once; the tasks of alpha and
        // beta print it again.
        expect(
          occurrences(first.output.slice(0, first.output.indexOf("> nx run ")), alphaAndBeta),
        ).toBe(1);
        // The uncached builds of alpha and beta wait for no lockfile task,
        // so they form a batch and a group of their own before gamma's.
        expect(calls(workspace)).toEqual([build, build, buildIn("{workspaceRoot}/tools/target")]);

        const second = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(second, 0);
        expect(calls(workspace)).toEqual([build]);
        expect(restored(second.output, "gamma:build")).toBe(true);
        expect(restored(second.output, "tools:build")).toBe(true);
        expect(restored(second.output, "alpha:build")).toBe(false);
        expect(restored(second.output, "beta:build")).toBe(false);

        // Without the file, alpha's build runs cargo, which builds the whole
        // workspace into its stage, where the file is that of whichever crate
        // cargo wrote last, and alpha's build moves it; neither build is
        // stored.
        rmSync(join(workspace.root, "rust/target/debug/cli"));
        const alone = await nx(workspace, ["run", "alpha:build"]);
        expectStatus(alone, 0);
        expect(calls(workspace)).toEqual([build]);
        expect(prints(workspace, "rust/target/debug/cli")).toMatch(/^(alpha|beta)$/);

        for (const run of ["first", "second"]) {
          const test = await nx(workspace, ["run", "alpha:test"]);
          expectStatus(test, 0, `The ${run} run of alpha:test`);
          expect({
            run,
            calls: [...new Set(taskCalls(workspace).map((call) => call.args[0]))],
          }).toEqual({ run, calls: ["build", "test"] });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "run the builds of crates of two workspaces with one artifact directory in every run",
    async () => {
      const workspace = FixtureWorkspace.create(
        "shared-executables",
        oneArtifactDirectory,
        betaRenamed,
      );
      try {
        const first = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(first, 0);
        const second = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(second, 0);
        const shared = buildIn("{workspaceRoot}/target");
        expect(calls(workspace)).toEqual([shared, shared]);
        for (const task of ["beta:build", "gamma:build"]) {
          expect({ task, restored: restored(second.output, task) }).toEqual({
            task,
            restored: true,
          });
        }
        // Each crate's build leaves its own file.
        expect(prints(workspace, "target/debug/cli")).toMatch(/^(alpha|tools)$/);
        rmSync(join(workspace.root, "target/debug/cli"));
        const alone = await nx(workspace, ["run", "tools:build"]);
        expectStatus(alone, 0);
        expect(calls(workspace)).toEqual([shared]);
        expect(prints(workspace, "target/debug/cli")).toBe("tools");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  // @mara verifies REQ-CACHE-OUTPUTS
  it.each(["true"])(
    "disable caching for shared files across separate plugin copies with NX_ISOLATE_PLUGINS=%s",
    async (isolation) => {
      const workspace = FixtureWorkspace.create(
        "shared-executables",
        oneArtifactDirectory,
        betaRenamed,
        entries("rust-alias"),
      );
      try {
        installAlias(workspace);
        const graph = await workspace.graph({ NX_ISOLATE_PLUGINS: isolation });
        const { alpha, gamma, rust, tools } = graph.projects;
        for (const project of [alpha, tools]) {
          expect(project.targets?.build).toMatchObject({ cache: false, outputs: [] });
        }
        expect(alpha.targets?.test.cache).toBe(false);
        expect(gamma.targets?.build.cache).toBe(true);
        expect(rust.targets?.doc.cache).toBe(false);
        expect(tools.targets?.doc.cache).toBe(false);
        for (const name of ["alpha", "tools"]) {
          expect(warningsOf(graph, name)).toContain(
            alphaAndTools("Cargo's artifact directory target, where"),
          );
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "cache both builds again, without the warning, once one binary is renamed",
    async () => {
      const workspace = FixtureWorkspace.create("shared-executables");
      try {
        const before = await workspace.graph();
        expect(before.projects.alpha.targets?.build.cache).toBe(false);
        writeFileSync(join(workspace.root, "rust/crates/alpha/Cargo.toml"), alphaRenamed);
        const first = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(first, 0);
        const second = await nx(workspace, ["run-many", "-t", "build"]);
        expectStatus(second, 0);
        expect(calls(workspace)).toEqual([]);
        for (const task of ["alpha:build", "beta:build", "gamma:build"]) {
          expect({ task, restored: restored(second.output, task) }).toEqual({
            task,
            restored: true,
          });
        }
        expect(first.output).not.toContain("put executables called");
        expect(second.output).not.toContain("put executables called");
        const graph = await workspace.graph();
        expect(graph.projects.alpha.targets?.test.cache).toBe(true);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});
