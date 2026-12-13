import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CargoWorkspace } from "../src/graph/discovery";
import type { GraphCheck } from "../src/generators/init/graph-check";
import { initReport, suggestedBuildDirSetting } from "../src/generators/init/report";
import {
  cargoDenyConfigurationFiles,
  optionalTools,
  wasmTriple,
} from "../src/tools/optional-tools";
import {
  changedFiles,
  expectStatus,
  FileChanges,
  FixtureName,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  repositoryFiles,
  testEnvironment,
  ToolFolders,
  withoutColours,
  workspaceCall,
} from "./harness";

// Tests for `init`. An Nx or Cargo release that the
// machine does not have is faked where the plugin reads its version, as in
// compatibility.spec.ts.

const pluginName = "@convesoft/nx-rust";

/** The names of every tool of init's table, in its order. */
const allTools = optionalTools.map((tool) => tool.name);

/** A repository that does not know the plugin yet. */
const unregistered: FileChanges = { "nx.json": "{}\n" };

/** The empty `targetDefaults` entries that init adds for the plugin's executors. */
const executorEntries = {
  "@convesoft/nx-rust:cargo": {},
  "@convesoft/nx-rust:cargo-outputs": {},
  "@convesoft/nx-rust:run": {},
  "@convesoft/nx-rust:lockfile": {},
  "@convesoft/nx-rust:release-publish": {},
};

/** `nx.json` after init in a repository that did not know the plugin. */
const registeredNxJson = { plugins: [pluginName], targetDefaults: executorEntries };

/**
 * Runs `init` in a copy of `fixture` without plugin entry, with no tool
 * installed.
 *
 * @param setup `env` adds variables to the run; `prepare` changes the
 *   workspace before it.
 */
async function runInit(
  fixture: FixtureName,
  files: FileChanges = {},
  test: (
    workspace: FixtureWorkspace,
    result: { status: number | null; output: string; changed: string[] },
  ) => void | Promise<void>,
  args: string[] = [],
  setup: {
    env?: Record<string, string>;
    prepare?: (workspace: FixtureWorkspace) => void;
  } = {},
): Promise<void> {
  const workspace = FixtureWorkspace.create(fixture, unregistered, files);
  const tools = new ToolFolders();
  try {
    setup.prepare?.(workspace);
    const before = repositoryFiles(workspace.root);
    const { status, output } = await workspace.nx(["g", `${pluginName}:init`, ...args], {
      ...tools.env(),
      ...setup.env,
    });
    const changed = changedFiles(before, repositoryFiles(workspace.root));
    await test(workspace, { status, output: withoutColours(output), changed });
  } finally {
    tools.remove();
    workspace.remove();
  }
}

/** The one line of tools that are missing and that nothing needs, or `undefined`. */
function notNeededLine(output: string): string | undefined {
  return output.split("\n").find((line) => line.includes("not needed by your settings"));
}

// @mara verifies REQ-INIT
describe("init", () => {
  it("declares no options", () => {
    const schema = JSON.parse(
      readFileSync(join(__dirname, "..", "src", "generators", "init", "schema.json"), "utf8"),
    );
    expect(schema.properties).toEqual({});
  });

  it("is the init generator that nx add runs", () => {
    const packageJson = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
    const generators = JSON.parse(
      readFileSync(join(__dirname, "..", packageJson.generators), "utf8"),
    );
    expect(Object.keys(generators.generators).sort()).toEqual(["binary", "init", "library"]);
  });

  it(
    "registers the plugin and adds the executors' target defaults in nx.json, and changes no other file",
    () =>
      runInit("subfolder-workspace", {}, (workspace, { status, output, changed }) => {
        expectStatus({ status, output }, 0);
        expect(changed).toEqual(["nx.json"]);
        expect(JSON.parse(readFileSync(join(workspace.root, "nx.json"), "utf8"))).toEqual(
          registeredNxJson,
        );
        expect(output).toContain(
          'Added "@convesoft/nx-rust:cargo": {}, "@convesoft/nx-rust:cargo-outputs": {}, "@convesoft/nx-rust:run": {}, "@convesoft/nx-rust:lockfile": {} and "@convesoft/nx-rust:release-publish": {} to targetDefaults in nx.json',
        );
        // Its check read the workspace as graph creation does.
        expect(workspace.cargoCalls()).toEqual([workspaceCall("rust")]);
        // No tool is installed and none is needed.
        expect(notNeededLine(output)).toBe(
          `Not installed and not needed by your settings: ${allTools.join(", ")}. A task that runs one of them fails and says how to get it.`,
        );
        // The build directory of rust/ is rust/target, inside the repository.
        expect(output).toContain("Cargo keeps the build directory");
        expect(output).toContain("  rust: rust/target\n");
        for (const line of suggestedBuildDirSetting) {
          expect(output).toContain(`  ${line}\n`);
        }
        expect(output).toContain("nx-rust does not write this setting.");
        expect(output).not.toContain("has no Cargo.toml");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "names every workspace whose build directory is inside the repository",
    () =>
      runInit("standalone-crate", {}, (_workspace, { status, output }) => {
        expectStatus({ status, output }, 0);
        expect(output).toContain("  rust: rust/target\n");
        expect(output).toContain("  tools/xtask: tools/xtask/target\n");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "names no workspace whose build directory Cargo keeps outside the repository",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "nx-rust-build-dir-"));
      try {
        await runInit(
          "subfolder-workspace",
          { "rust/.cargo/config.toml": `[build]\nbuild-dir = ${JSON.stringify(outside)}\n` },
          (_workspace, { status, output, changed }) => {
            expectStatus({ status, output }, 0);
            expect(changed).toEqual(["nx.json"]);
            expect(output).not.toContain("Cargo keeps the build directory");
          },
        );
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "prints graph creation's warning about a Cargo directory inside the repository that Nx does not ignore",
    () =>
      // Without .gitignore, nothing leaves rust/target out (cargo-directories.spec.ts).
      runInit(
        "subfolder-workspace",
        { ".gitignore": null },
        (_workspace, { status, output, changed }) => {
          const warning =
            "nx-rust: rust/target, Cargo's build and artifact directory of the Cargo workspace in rust, lies inside the repository, and no .gitignore or .nxignore leaves it out of the files that Nx reads.";

          expectStatus({ status, output }, 0);
          expect(changed).toEqual(["nx.json"]);
          expect(output.split(warning)).toHaveLength(2);
          expect(output).toContain(
            "Add the line /rust/target/ to the .gitignore at the repository root.",
          );
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "warns about the napi CLI where a crate has a napi-build target and Node resolves no @napi-rs/cli from its folder",
    () =>
      runInit("napi-addons", {}, (_workspace, { status, output }) => {
        expectStatus({ status, output }, 0);
        expect(output).toContain(
          "The napi CLI is not installed, but the napi-build target of the crate addon-a in rust/crates/addon-a and the napi-build target of the crate addon-b in rust/crates/addon-b need it. Add @napi-rs/cli 3.4.0 or a later 3.x release",
        );
        expect(notNeededLine(output)).not.toContain("napi");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "counts the napi CLI as installed where Node resolves @napi-rs/cli from each such crate's folder",
    () =>
      runInit(
        "napi-addons",
        {},
        (_workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(output).not.toContain("The napi CLI is not installed");
          expect(notNeededLine(output)).not.toContain("napi");
        },
        [],
        {
          prepare: (workspace) => {
            const folder = join(workspace.root, "node_modules", "@napi-rs");
            mkdirSync(folder, { recursive: true });
            symlinkSync(
              realpathSync(dirname(require.resolve("@napi-rs/cli/package.json"))),
              join(folder, "cli"),
              "dir",
            );
          },
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "warns about the wasm-bindgen CLI and the wasm target where a crate has a wasm-build target",
    () =>
      runInit("wasm-packages", {}, (_workspace, { status, output }) => {
        const needs =
          "the wasm-build target of the crate codec in rust/crates/codec and the wasm-build target of the crate codec-b in rust/crates/codec-b need it.";
        expectStatus({ status, output }, 0);
        expect(output).toContain(`The wasm-bindgen CLI is not installed, but ${needs}`);
        expect(output).toContain(
          `The ${wasmTriple} target is not installed, but ${needs} Install it with \`rustup target add ${wasmTriple}\`.`,
        );
        expect(notNeededLine(output)).not.toContain("wasm");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "counts the wasm tools as installed where PATH has the CLI and rustc's sysroot the wasm target",
    async () => {
      const tools = new ToolFolders();
      try {
        const sysroot = join(tools.base, "sysroot");
        mkdirSync(join(sysroot, "lib", "rustlib", wasmTriple), { recursive: true });
        tools.install(tools.path, "rustc", sysroot);
        tools.install(tools.path, "wasm-bindgen");
        await runInit(
          "wasm-packages",
          {},
          (_workspace, { status, output }) => {
            expectStatus({ status, output }, 0);
            expect(output).not.toMatch(/wasm-bindgen CLI is not installed|target is not installed/);
            expect(notNeededLine(output)).not.toContain("wasm");
          },
          [],
          { env: { PATH: tools.path } },
        );
      } finally {
        tools.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "warns about cargo-nextest where a workspace's settings choose the nextest runner",
    () =>
      runInit(
        "two-workspaces",
        {
          "tools/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\ntestRunner = "nextest"\n`,
        },
        (_workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(output).toContain(
            "cargo-nextest is not installed, but the nextest runner that the Cargo workspace in tools chooses for its test targets (testRunner) needs it. Install it as https://nexte.st/docs/installation/ describes.",
          );
          // The workspace at the repository root keeps the cargo runner.
          expect(output).not.toContain("the Cargo workspace in the repository root chooses");
          expect(notNeededLine(output)).not.toContain("cargo-nextest");
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "warns about cargo-affected where a workspace's settings turn on affectedTests",
    () =>
      runInit(
        "two-workspaces",
        {
          "tools/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\ntestRunner = "nextest"\naffectedTests = true\n`,
        },
        (_workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(output).toContain(
            "cargo-affected is not installed, but the selection of affected tests that the Cargo workspace in tools turns on for its test targets (affectedTests) needs it. Install it as https://github.com/max-sixty/cargo-affected describes.",
          );
          expect(output).not.toContain("the Cargo workspace in the repository root turns on");
          expect(notNeededLine(output)).not.toContain("cargo-affected");
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "fails, and adds nothing, where a workspace turns on affectedTests without the nextest runner",
    () =>
      runInit(
        "two-workspaces",
        {
          "tools/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\naffectedTests = true\n`,
        },
        (_workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 1);
          expect(output).toContain(
            "nx-rust was not added to nx.json: Nx could not create the project graph with it.",
          );
          expect(output).toContain(
            'tools/Cargo.toml: affectedTests is true (from [workspace.metadata.nx] in tools/Cargo.toml), but testRunner is "cargo" (from the default): the selection of affected tests runs only with the nextest runner. Set testRunner = "nextest" under [workspace.metadata.nx] in tools/Cargo.toml, or in the options of the plugin\'s entry in nx.json, or remove affectedTests.',
          );
          expect(changed).toEqual([]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "warns about cargo-deny where a workspace root has a cargo-deny configuration file",
    () =>
      runInit("subfolder-workspace", { "rust/deny.toml": "" }, (_workspace, { status, output }) => {
        expectStatus({ status, output }, 0);
        expect(output).toContain(
          "cargo-deny is not installed, but the deny target that rust/deny.toml gives the Cargo workspace in rust needs it. Install it with `cargo install --locked cargo-deny`",
        );
        expect(notNeededLine(output)).not.toContain("cargo-deny");
        // cargo-audit stays on the line: no setting asks for audit.
        expect(notNeededLine(output)).toContain("cargo-audit");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "leaves an existing entry with its options and the executors' target defaults as they are and reports again",
    async () => {
      const nxJson = `${JSON.stringify(
        {
          plugins: [
            {
              plugin: pluginName,
              exclude: ["tools/**"],
              options: { targetNames: { test: "unit-test" } },
            },
          ],
          namedInputs: { default: ["{projectRoot}/**/*"] },
          targetDefaults: { build: { cache: true }, ...executorEntries },
        },
        null,
        4,
      )}\n`;
      // The harness cannot load the plugin by its package name, which only
      // the end-to-end suite installs, so Nx skips the graph it would create
      // before the generator; init's own check still runs.
      await runInit(
        "subfolder-workspace",
        { "nx.json": nxJson },
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual([]);
          expect(readFileSync(join(workspace.root, "nx.json"), "utf8")).toBe(nxJson);
          expect(workspace.cargoCalls()).toEqual([workspaceCall("rust")]);
          expect(notNeededLine(output)).toContain("cargo-audit");
          expect(output).toContain("  rust: rust/target\n");
        },
        ["--skipProjectGraph"],
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "adds only the missing executors' target defaults where the plugin is registered already",
    async () => {
      const plugins = [{ plugin: pluginName, options: { targetNames: { test: "unit-test" } } }];
      const targetDefaults = {
        build: { cache: true },
        "@convesoft/nx-rust:run": {},
        "@convesoft/nx-rust:lockfile": {},
      };
      await runInit(
        "subfolder-workspace",
        { "nx.json": `${JSON.stringify({ plugins, targetDefaults }, null, 2)}\n` },
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual(["nx.json"]);
          expect(JSON.parse(readFileSync(join(workspace.root, "nx.json"), "utf8"))).toEqual({
            plugins,
            targetDefaults: {
              ...targetDefaults,
              "@convesoft/nx-rust:cargo": {},
              "@convesoft/nx-rust:cargo-outputs": {},
              "@convesoft/nx-rust:release-publish": {},
            },
          });
          expect(output).toContain(
            'Added "@convesoft/nx-rust:cargo": {}, "@convesoft/nx-rust:cargo-outputs": {} and "@convesoft/nx-rust:release-publish": {} to targetDefaults in nx.json',
          );
        },
        ["--skipProjectGraph"],
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "writes the combined target defaults into nx.json where only the file it extends has them",
    () =>
      runInit(
        "subfolder-workspace",
        {
          "nx.json": `${JSON.stringify({ extends: "./nx-base.json" })}\n`,
          "nx-base.json": `${JSON.stringify({ targetDefaults: { build: { cache: true } } })}\n`,
        },
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual(["nx.json"]);
          expect(JSON.parse(readFileSync(join(workspace.root, "nx.json"), "utf8"))).toEqual({
            extends: "./nx-base.json",
            plugins: [pluginName],
            targetDefaults: { build: { cache: true }, ...executorEntries },
          });
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "changes nothing with --dry-run and still reports",
    () =>
      runInit(
        "subfolder-workspace",
        {},
        (_workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual([]);
          expect(output).toContain("UPDATE nx.json");
          expect(notNeededLine(output)).toContain("cargo-audit");
        },
        ["--dry-run"],
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "registers the plugin, runs no cargo and says how to create a crate where there is no Cargo.toml",
    () =>
      runInit("subfolder-workspace", { rust: null }, async (workspace, { status, output }) => {
        expectStatus({ status, output }, 0);
        expect(JSON.parse(readFileSync(join(workspace.root, "nx.json"), "utf8"))).toEqual(
          registeredNxJson,
        );
        expect(workspace.cargoCalls()).toEqual([]);
        expect(output).toContain("The repository has no Cargo.toml yet.");
        expect(output).toContain(`nx g ${pluginName}:library <directory>`);
        expect(output).not.toContain("Cargo keeps the build directory");

        // The positive control: following that advice in the same setting
        // runs cargo, and the log shows it.
        const created = await workspace.nx(
          ["g", `${pluginName}:library`, "crates/first", "--skipProjectGraph"],
          {},
        );
        expectStatus(created, 0);
        expect(workspace.cargoCalls()).toEqual([
          { cwd: ".", args: ["new", "--vcs", "none", "--lib", "crates/first"] },
        ]);
      }),
    HARNESS_TIMEOUT,
  );

  it.each([
    ["with a Cargo workspace", {}],
    ["without a Cargo.toml", { rust: null }],
  ])(
    "registers the plugin and warns once with a newer Nx major and NX_RUST_ALLOW_UNSUPPORTED_NX=true, %s",
    (_case, files: FileChanges) => {
      const installedMajor = Number(require("nx/package.json").version.split(".")[0]);
      const newerNx = `${installedMajor + 1}.0.0`;
      return runInit(
        "subfolder-workspace",
        files,
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual(["nx.json"]);
          expect(JSON.parse(readFileSync(join(workspace.root, "nx.json"), "utf8"))).toEqual(
            registeredNxJson,
          );
          const warning = `nx-rust has not been checked with Nx ${newerNx}, which is installed in this repository: this version of ${pluginName} supports Nx ${installedMajor}.`;
          expect(output.split(warning)).toHaveLength(2);
          expect(output).toContain(
            `It continues because NX_RUST_ALLOW_UNSUPPORTED_NX is true, but nobody has checked its cache keys and batching on Nx ${installedMajor + 1}.`,
          );
        },
        [],
        {
          prepare: (workspace) => workspace.useNx(newerNx),
          env: { NX_RUST_ALLOW_UNSUPPORTED_NX: "true" },
        },
      );
    },
    HARNESS_TIMEOUT,
  );

  describe("when graph creation would fail", () => {
    it(
      "stops with graph creation's message and changes nothing when cargo cannot be found",
      async () => {
        const workspace = FixtureWorkspace.create("subfolder-workspace", unregistered);
        try {
          // The harness puts the wrapper's folder first on PATH, so the
          // wrapper goes. Nx starts Node by its full path and needs nothing
          // on PATH.
          rmSync(join(workspace.cargo.binDirectory, "cargo"));
          const empty = join(workspace.root, "..", "empty");
          mkdirSync(empty);
          const before = repositoryFiles(workspace.root);

          const result = await workspace.nx(["g", `${pluginName}:init`], { PATH: empty });
          const { status } = result;
          const output = withoutColours(result.output);

          expectStatus({ status, output }, 1);
          expect(output).toContain(
            "nx-rust was not added to nx.json: Nx could not create the project graph with it.",
          );
          expect(output).toMatch(
            /could not read the Cargo workspace of rust\/Cargo\.toml: cargo was not found on PATH/,
          );
          expect(output).toContain("Install a Rust toolchain or put cargo on PATH");
          expect(output).toContain(
            `nx.json is unchanged. Fix the problem above and run \`nx add ${pluginName}\` again.`,
          );
          expect(changedFiles(before, repositoryFiles(workspace.root))).toEqual([]);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    /** Checks that init stopped with `message` and wrote nothing. */
    function expectStopped(
      result: { status: number | null; output: string; changed: string[] },
      ...messages: string[]
    ): void {
      expectStatus(result, 1);
      expect(result.output).toContain(
        "nx-rust was not added to nx.json: Nx could not create the project graph with it.",
      );
      for (const message of messages) {
        expect(result.output).toContain(message);
      }
      expect(result.output).toContain(
        `nx.json is unchanged. Fix the problem above and run \`nx add ${pluginName}\` again.`,
      );
      expect(result.changed).toEqual([]);
    }

    const installedMajor = Number(require("nx/package.json").version.split(".")[0]);
    const newerNx = `${installedMajor + 1}.0.0`;
    const olderNx = `${installedMajor - 1}.4.2`;
    const untested = `nx-rust has not been checked with Nx ${newerNx}, which is installed in this repository: this version of ${pluginName} supports Nx ${installedMajor}.`;

    it.each([
      ["with a Cargo workspace", {}],
      ["without a Cargo.toml", { rust: null }],
    ])(
      "stops with an Nx major newer than the supported ones, %s",
      (_case, files: FileChanges) =>
        runInit(
          "subfolder-workspace",
          files,
          (workspace, result) => {
            expectStopped(
              result,
              untested,
              `set NX_RUST_ALLOW_UNSUPPORTED_NX=true to try this one with Nx ${installedMajor + 1}`,
            );
            expect(workspace.cargoCalls()).toEqual([]);
          },
          [],
          { prepare: (workspace) => workspace.useNx(newerNx) },
        ),
      HARNESS_TIMEOUT,
    );

    it.each([
      ["with a Cargo workspace", {}],
      ["without a Cargo.toml", { rust: null }],
    ])(
      "stops with an Nx major older than the supported ones, %s, whatever NX_RUST_ALLOW_UNSUPPORTED_NX says",
      (_case, files: FileChanges) =>
        runInit(
          "subfolder-workspace",
          files,
          (workspace, result) => {
            expectStopped(
              result,
              `nx-rust does not support Nx ${olderNx}, which is installed in this repository: this version of ${pluginName} supports Nx ${installedMajor}.`,
              "NX_RUST_ALLOW_UNSUPPORTED_NX applies only to Nx majors newer than the supported ones.",
            );
            expect(workspace.cargoCalls()).toEqual([]);
          },
          [],
          {
            prepare: (workspace) => workspace.useNx(olderNx),
            env: { NX_RUST_ALLOW_UNSUPPORTED_NX: "true" },
          },
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "stops when the version of the installed Nx cannot be read",
      () =>
        runInit(
          "subfolder-workspace",
          {},
          (workspace, result) => {
            expectStopped(
              result,
              '/nx-not-a-version/node_modules/nx/package.json gives the version "not-a-version".',
              `This version of ${pluginName} supports Nx ${installedMajor}. Reinstall nx, or install a supported version of it, then run the command again.`,
            );
            expect(workspace.cargoCalls()).toEqual([]);
          },
          [],
          { prepare: (workspace) => workspace.useNx("not-a-version") },
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "stops with the version found and the version required when Cargo is older than 1.91",
      () =>
        runInit(
          "subfolder-workspace",
          {},
          (workspace, result) => {
            expectStopped(
              result,
              "nx-rust needs Cargo 1.91 or later, but the cargo that reads the Cargo workspace of rust/Cargo.toml is cargo 1.90.0 (0000000 2025-01-01).",
            );
            expect(workspace.cargoCalls()).toEqual([
              workspaceCall("rust"),
              { cwd: "rust", args: ["--version"] },
            ]);
          },
          [],
          { env: { NX_RUST_TEST_CARGO_VERSION: "1.90.0" } },
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "stops when a workspace pins a toolchain that is not installed, and installs none",
      async () => {
        // A custom toolchain name, which rustup cannot download in any case.
        const toolchain = "nx-rust-missing-toolchain";
        const toolchains = () =>
          spawnSync("rustup", ["toolchain", "list"], { env: testEnvironment(), encoding: "utf8" })
            .stdout;
        const before = toolchains();
        await runInit(
          "subfolder-workspace",
          { "rust/rust-toolchain.toml": `[toolchain]\nchannel = "${toolchain}"\n` },
          (_workspace, result) =>
            expectStopped(
              result,
              "`cargo metadata` failed for the Cargo workspace of rust/Cargo.toml",
              `toolchain '${toolchain}'`,
              "is not installed",
              "Fix what cargo reports, so that `cargo metadata --no-deps` succeeds in rust.",
            ),
        );
        expect(toolchains()).toBe(before);
      },
      HARNESS_TIMEOUT,
    );

    it(
      "stops with the messages of Nx and of the plugin when two crates get one project name",
      () =>
        runInit("name-collision", {}, (workspace, result) => {
          expectStopped(
            result,
            // Nx's own error, from merging the projects.
            "The following projects are defined in multiple locations:",
            // The plugin's, from createDependencies, as graph creation gives it.
            `The "${pluginName}" plugin threw an error while creating dependencies: nx-rust would give 2 projects the name "api", and Nx needs every project name to be unique:`,
            "- the crate api in rust/crates/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest",
            "- the crate api in tools/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest",
          );
          // One report per workspace, as graph creation reads them. It reads
          // the two at the same time, so the log's order is not fixed.
          expect(workspace.cargoCalls().sort((a, b) => a.cwd.localeCompare(b.cwd))).toEqual([
            workspaceCall("rust"),
            workspaceCall("tools/api"),
          ]);
        }),
      HARNESS_TIMEOUT,
    );

    // The positive control: with the projects of Nx's own plugins merged in,
    // as graph creation merges them, the name that a project.json gives one
    // of the crates ends the collision.
    it(
      "registers the plugin when a project.json gives one of two such crates another name",
      () =>
        runInit(
          "name-collision",
          { "tools/api/project.json": '{ "name": "toolbox" }\n' },
          (_workspace, { status, output, changed }) => {
            expectStatus({ status, output }, 0);
            expect(output).not.toContain("nx-rust would give");
            expect(changed).toEqual(["nx.json"]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    // One case for each way graph creation can fail: in createNodes, the
    // plugin's options, cargo or a manifest; Nx's merge and createDependencies
    // on the projects together; createDependencies on the configuration that
    // Nx merged over the inferred targets. (The Nx version, checked when the
    // plugin loads, has tests of its own above.) Init checks the graph as
    // graph creation does, so for each way it stops, writes nothing and
    // prints what graph creation reports for the same files. The target
    // table is the last check of createNodes and the targetDefaults entry
    // the last of createDependencies, so those cases show that init runs each
    // hook to its end. What each message says, the remedy included, is
    // checked where that error's own case is, in the spec of the part of the
    // plugin that reports it.
    it.each<{ way: string; files: FileChanges; options?: object; targetDefaults?: object }>([
      {
        way: 'a problem in a manifest, such as an inputs list without "..." in a crate\'s target table',
        files: {
          "rust/crates/model/Cargo.toml": (manifest) =>
            `${manifest}\n[package.metadata.nx.targets.test]\ninputs = ["default"]\n`,
        },
      },
      {
        way: "a problem between projects, such as a crate that gets the name of its workspace's workspace project",
        files: {
          "rust/crates/model/Cargo.toml": (manifest) =>
            `${manifest}\n[package.metadata.nx]\nname = "rust"\n`,
        },
      },
      // Only an nx.json that registers the plugin can give its entry options,
      // as a second run of init finds it.
      {
        way: "a problem in the options of the plugin's entry, such as an option that nx-rust does not know",
        files: {},
        options: { namePrefix: "rust-" },
      },
      {
        way: "cargo itself, such as on a configuration file that it reads and that is no valid TOML",
        files: { "rust/.cargo/config.toml": "paths = [\n" },
      },
      // Init keeps an entry keyed by the plugin's executor as it is, so that
      // it changes the inferred targets once Nx has merged them.
      {
        way: 'a check of the configuration that Nx merged over the inferred targets, such as a targetDefaults entry whose inputs leave out "..."',
        files: {},
        targetDefaults: { [`${pluginName}:cargo`]: { inputs: ["default"] } },
      },
    ])(
      "stops where graph creation fails on $way, prints what graph creation reports, and writes nothing",
      async ({ files, options, targetDefaults }) => {
        // The harness registers the plugin by its path for graph creation.
        const workspace = FixtureWorkspace.create("subfolder-workspace", files, {
          "nx.json": (nxJson) => {
            const config = JSON.parse(nxJson);
            return JSON.stringify({
              ...config,
              plugins: config.plugins.map((entry: string | { plugin: string }) => ({
                plugin: typeof entry === "string" ? entry : entry.plugin,
                ...(options === undefined ? {} : { options }),
              })),
              ...(targetDefaults === undefined ? {} : { targetDefaults }),
            });
          },
        });
        const tools = new ToolFolders();
        try {
          const failure = await workspace.graph().then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(failure).toBeInstanceOf(GraphCreationError);
          // What the plugin and Nx said, each line, without Nx's headings.
          const reported = (failure as GraphCreationError).errors
            .flatMap((message) => message.split("\n"))
            .map((line) => line.trim())
            .filter((line) => line !== "");
          expect(reported).not.toEqual([]);

          // Then without the plugin, or with its entry as init finds it.
          writeFileSync(
            join(workspace.root, "nx.json"),
            `${JSON.stringify({
              ...(options === undefined ? {} : { plugins: [{ plugin: pluginName, options }] }),
              ...(targetDefaults === undefined ? {} : { targetDefaults }),
            })}\n`,
          );
          const before = repositoryFiles(workspace.root);
          const { status, output } = await workspace.nx(
            ["g", `${pluginName}:init`, ...(options === undefined ? [] : ["--skipProjectGraph"])],
            tools.env(),
          );
          const shown = withoutColours(output);

          expectStatus({ status, output }, 1);
          expect(shown).toContain(
            options === undefined
              ? "nx-rust was not added to nx.json: Nx could not create the project graph with it."
              : "Nx cannot create the project graph with nx-rust as nx.json registers it.",
          );
          for (const line of reported) {
            expect(shown).toContain(line);
          }
          expect(shown).toContain(
            `nx.json is unchanged. Fix the problem above and run \`nx add ${pluginName}\` again.`,
          );
          expect(changedFiles(before, repositoryFiles(workspace.root))).toEqual([]);
        } finally {
          tools.remove();
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    it(
      "stops with cargo's message and changes nothing when cargo metadata fails on a root manifest that is no valid TOML",
      () =>
        runInit(
          "two-workspaces",
          { "tools/Cargo.toml": (manifest) => `${manifest}\nnot toml\n` },
          (_workspace, { status, output, changed }) => {
            expectStatus({ status, output }, 1);
            expect(output).toContain("nx-rust was not added to nx.json");
            expect(output).toContain(
              "`cargo metadata` failed for the Cargo workspace of tools/Cargo.toml",
            );
            expect(output).toContain("cargo exited with status 101");
            expect(output).toContain(
              "Fix what cargo reports, so that `cargo metadata --no-deps` succeeds in tools.",
            );
            expect(output).toContain("nx.json is unchanged.");
            expect(changed).toEqual([]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "stops a second run on an nx.json that lists the plugin without the executors' entries, and writes nothing",
      () =>
        runInit(
          "subfolder-workspace",
          {
            "nx.json": `${JSON.stringify({ plugins: [pluginName] })}\n`,
            "rust/crates/api/Cargo.toml": "[package\n",
          },
          (workspace, { status, output, changed }) => {
            expectStatus({ status, output }, 1);
            expect(output).toContain(
              "Nx cannot create the project graph with nx-rust as nx.json registers it.",
            );
            expect(output).toContain(
              "`cargo metadata` failed for the Cargo workspace of rust/Cargo.toml",
            );
            expect(output).toContain("nx.json is unchanged.");
            expect(output).not.toContain("to targetDefaults in nx.json");
            expect(changed).toEqual([]);
            expect(workspace.cargoCalls()).toEqual([workspaceCall("rust")]);
          },
          // As above: the harness cannot load the registered plugin by name.
          ["--skipProjectGraph"],
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "stops with Nx's error when a crate has the name of a JS project in another folder",
      () =>
        runInit(
          "subfolder-workspace",
          { "web/project.json": '{ "name": "api" }\n' },
          (_workspace, result) => {
            expectStopped(result, "The following projects are defined in multiple locations:");
            expect(result.output).toContain("  - web");
            expect(result.output).toContain("  - rust/crates/api");
          },
        ),
      HARNESS_TIMEOUT,
    );
  });
});

describe("init's report of tools", () => {
  let tools: ToolFolders;
  let root: string;

  beforeEach(() => {
    tools = new ToolFolders();
    root = join(tools.base, "repo");
    mkdirSync(join(root, "rust"), { recursive: true });
  });

  afterEach(() => tools.remove());

  /** The report for a repository with one workspace in `rust`, whose files `files` adds. */
  function report(files: string[] = [], env: Record<string, string> = tools.env()) {
    for (const file of files) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    const workspace = { root: "rust", report: {}, members: [] } as unknown as CargoWorkspace;
    const check: GraphCheck = { manifests: ["rust/Cargo.toml"], workspaces: [workspace] };
    return initReport(check, root, env);
  }

  it("lists every missing tool that nothing needs on one line", () => {
    const { warnings, info } = report();

    expect(warnings).toEqual([]);
    expect(info).toEqual([
      `Not installed and not needed by your settings: ${allTools.join(", ")}. A task that runs one of them fails and says how to get it.`,
    ]);
  });

  it.each(cargoDenyConfigurationFiles)(
    "warns that cargo-deny is missing where the workspace root has %s",
    (file) => {
      const { warnings, info } = report([`rust/${file}`]);

      expect(warnings).toEqual([
        `cargo-deny is not installed, but the deny target that rust/${file} gives the Cargo workspace in rust needs it. Install it with \`cargo install --locked cargo-deny\` (https://crates.io/crates/cargo-deny).`,
      ]);
      expect(info[0]).not.toContain("cargo-deny");
    },
  );

  it("warns that cargo-nextest is missing for each workspace whose settings choose the nextest runner", () => {
    const workspaces = ["rust", "tools"].map(
      (root) => ({ root, report: {}, members: [] }) as unknown as CargoWorkspace,
    );
    const { warnings, info } = initReport(
      { manifests: [], workspaces, nextestWorkspaces: ["rust", "tools"] },
      root,
      tools.env(),
    );

    expect(warnings).toEqual([
      "cargo-nextest is not installed, but the nextest runner that the Cargo workspace in rust chooses for its test targets (testRunner) and the nextest runner that the Cargo workspace in tools chooses for its test targets (testRunner) need it. Install it as https://nexte.st/docs/installation/ describes.",
    ]);
    expect(info[0]).not.toContain("cargo-nextest");
    tools.install(tools.path, "cargo-nextest");
    expect(
      initReport({ manifests: [], workspaces, nextestWorkspaces: ["rust"] }, root, tools.env())
        .warnings,
    ).toEqual([]);
  });

  it("warns that cargo-affected and the llvm-tools component are missing for each workspace that turns on affectedTests", () => {
    const workspaces = ["rust", "tools"].map(
      (root) => ({ root, report: {}, members: [] }) as unknown as CargoWorkspace,
    );
    const { warnings, info } = initReport(
      {
        manifests: [],
        workspaces,
        nextestWorkspaces: ["rust", "tools"],
        affectedTestsWorkspaces: ["tools"],
      },
      root,
      tools.env(),
    );

    expect(warnings).toContain(
      "cargo-affected is not installed, but the selection of affected tests that the Cargo workspace in tools turns on for its test targets (affectedTests) needs it. Install it as https://github.com/max-sixty/cargo-affected describes.",
    );
    expect(warnings).toContain(
      "The llvm-tools component (llvm-cov and llvm-profdata) is not installed, but the coverage collection that the Cargo workspace in tools gets with the selection of affected tests (affectedTests) needs it. Install it with `rustup component add llvm-tools` for the toolchain of the workspace, or put the llvm-cov and llvm-profdata of that toolchain's LLVM version on PATH.",
    );
    expect(info[0]).not.toContain("cargo-affected");
    tools.install(tools.path, "cargo-affected");
    tools.install(tools.path, "llvm-cov");
    tools.install(tools.path, "llvm-profdata");
    expect(
      initReport(
        { manifests: [], workspaces, affectedTestsWorkspaces: ["tools"] },
        root,
        tools.env(),
      ).warnings,
    ).toEqual([]);
  });

  it("warns that cargo-hakari is missing where a workspace uses the hakari strategy", () => {
    const workspace = { root: "rust", report: {}, members: [] } as unknown as CargoWorkspace;
    const check: GraphCheck = {
      manifests: ["rust/Cargo.toml"],
      workspaces: [workspace],
      strategies: new Map([["rust", "hakari"]]),
    };
    const { warnings, info } = initReport(check, root, tools.env());

    expect(warnings).toEqual([
      "cargo-hakari is not installed, but the hakari-check target of the Cargo workspace in rust needs it. Install it with `cargo install --locked cargo-hakari` (https://docs.rs/cargo-hakari).",
    ]);
    expect(info[0]).not.toContain("cargo-hakari");
    // Under the fallback, nothing needs it.
    const fallback = initReport(
      { ...check, strategies: new Map([["rust", "workspace-build"]]) },
      root,
      tools.env(),
    );
    expect(fallback.warnings).toEqual([]);
    expect(fallback.info[0]).toContain("cargo-hakari");
  });

  it("counts a cargo-deny configuration file only in a workspace root", () => {
    const { warnings, info } = report(["deny.toml", "rust/crates/api/deny.toml"]);

    expect(warnings).toEqual([]);
    expect(info[0]).toContain("cargo-deny");
  });

  it("finds cargo subcommands in the Cargo home and on PATH", () => {
    tools.install(join(tools.cargoHome, "bin"), "cargo-audit");
    tools.install(tools.path, "cargo-deny");
    tools.install(tools.path, "cargo-nextest");

    const { warnings, info } = report(["rust/deny.toml"]);

    expect(warnings).toEqual([]);
    expect(info[0]).not.toMatch(/cargo-audit|cargo-deny|cargo-nextest/);
    expect(info[0]).toContain("cargo-affected");
  });

  it("finds the napi CLI in the repository's node_modules/.bin", () => {
    tools.install(join(root, "node_modules", ".bin"), "napi");

    expect(report().info[0]).not.toContain("napi");
  });

  it("finds the wasm target in the sysroot of the repository's rustc", () => {
    const sysroot = join(tools.base, "sysroot");
    mkdirSync(join(sysroot, "lib", "rustlib", wasmTriple), { recursive: true });
    tools.install(tools.path, "rustc", sysroot);
    tools.install(tools.path, "wasm-bindgen");

    expect(report().info[0]).not.toMatch(/wasm/);
  });

  it("says nothing about tools when all are installed", () => {
    for (const name of [
      "cargo-nextest",
      "cargo-affected",
      "llvm-cov",
      "llvm-profdata",
      "cargo-hakari",
      "cargo-audit",
      "cargo-deny",
      "wasm-bindgen",
      "napi",
    ]) {
      tools.install(tools.path, name);
    }
    const sysroot = join(tools.base, "sysroot");
    mkdirSync(join(sysroot, "lib", "rustlib", wasmTriple), { recursive: true });
    tools.install(tools.path, "rustc", sysroot);

    expect(report(["rust/deny.toml"])).toEqual({ warnings: [], info: [] });
  });
});

describe("init's list of build directories inside the repository", () => {
  // Cargo writes to the folder that the system reaches through the path that
  // it reports, which decides and names the directory.
  let tools: ToolFolders;
  let root: string;

  beforeEach(() => {
    tools = new ToolFolders();
    root = join(realpathSync(tools.base), "repo");
    mkdirSync(join(root, "rust"), { recursive: true });
  });

  afterEach(() => tools.remove());

  /** The lines that list a build directory for the workspace in rust, whose report gives `directory`. */
  function listed(directory: string): string[] {
    const workspace = {
      root: "rust",
      report: { build_directory: directory },
      members: [],
    } as unknown as CargoWorkspace;
    const check: GraphCheck = { manifests: ["rust/Cargo.toml"], workspaces: [workspace] };
    return initReport(check, root, tools.env())
      .info.flatMap((text) => text.split("\n"))
      .filter((line) => line.startsWith("  rust: "));
  }

  it("lists the folder as the path names it where no link is on the way", () => {
    expect(listed(`${root}/rust/target`)).toEqual(["  rust: rust/target"]);
  });

  it("does not list a directory that a link inside the repository leads outside", () => {
    symlinkSync("../../outside", join(root, "rust", "out"));

    expect(listed(`${root}/rust/out`)).toEqual([]);
  });

  it("lists the folder inside the repository that a link outside it leads to", () => {
    const link = join(dirname(root), "outside-link");
    symlinkSync(join(root, "rust", "out"), link);

    expect(listed(`${root}/rust/../../outside-link`)).toEqual([
      `  rust: rust/out (reached through ${root}/rust/../../outside-link)`,
    ]);
  });

  it("lists the folder inside the repository that a link leads to, not the one that the path names as text", () => {
    mkdirSync(join(root, "deep", "child"), { recursive: true });
    symlinkSync("../deep/child", join(root, "rust", "link"));

    expect(listed(`${root}/rust/link/../target`)).toEqual([
      `  rust: deep/target (reached through ${root}/rust/link/../target)`,
    ]);
  });
});

describe("init with an Nx whose internals differ", () => {
  // The modules through which init runs graph creation. Each test replaces
  // them for one run of the generator, the way a later Nx release could
  // change them.
  const internalsPath = require.resolve("nx/src/devkit-internals");
  const pluginsPath = require.resolve("nx/src/project-graph/plugins/get-plugins");
  const filesPath = require.resolve("nx/src/project-graph/utils/retrieve-workspace-files");
  const nxVersion: string = require("nx/package.json").version;
  let workspace: FixtureWorkspace;

  beforeEach(() => {
    workspace = FixtureWorkspace.create("subfolder-workspace", unregistered);
  });

  afterEach(() => {
    for (const path of [internalsPath, pluginsPath, filesPath]) {
      jest.dontMock(path);
    }
    jest.resetModules();
    workspace.remove();
  });

  type Change = (module: Record<string, unknown>) => Record<string, unknown>;

  // The real internals cannot run here, because Nx in this process knows
  // only this repository's files; the nx g tests above and the end-to-end
  // suite run them. Stand-ins of the expected shape run each entry's
  // createNodes on no files, load no other plugin and find no files, which
  // lets init register the plugin.
  const working: Required<Record<"internals" | "plugins" | "files", Change>> = {
    internals: (internals) => ({
      ...internals,
      retrieveProjectConfigurations: async (
        plugins: { specifiedPlugins: { createNodes: [string, Function] }[] },
        workspaceRoot: string,
        nxJson: unknown,
      ) => {
        for (const plugin of plugins.specifiedPlugins) {
          await plugin.createNodes[1]([], { nxJsonConfiguration: nxJson, workspaceRoot });
        }
        return { projects: {}, projectRootMap: {}, matchingProjectFiles: [] };
      },
    }),
    plugins: (plugins) => ({
      ...plugins,
      getPluginsSeparated: async () => ({ specifiedPlugins: [], defaultPlugins: [] }),
    }),
    files: (files) => ({
      ...files,
      retrieveWorkspaceFiles: async () => ({
        fileMap: { projectFileMap: {}, nonProjectFiles: [] },
        rustReferences: {},
      }),
    }),
  };

  /**
   * Runs init on the fixture with Nx's internals as `changes` make them, on
   * top of the working stand-ins, and returns its error and changes: those
   * in Nx's file tree, which Nx writes only after a generator that
   * succeeds, and the files that changed on disk during the run.
   */
  async function initWith(
    changes: Partial<Record<"internals" | "plugins" | "files", Change>> = {},
  ): Promise<{ error: unknown; changed: string[] }> {
    jest.resetModules();
    for (const [key, path] of [
      ["internals", internalsPath],
      ["plugins", pluginsPath],
      ["files", filesPath],
    ] as const) {
      const actual = jest.requireActual(path);
      jest.doMock(path, () =>
        (changes[key] ?? ((m: Record<string, unknown>) => m))(working[key]({ ...actual })),
      );
    }
    const { initGenerator } = require("../src/generators/init/init");
    const { FsTree } = require("nx/src/generators/tree");
    const tree = new FsTree(workspace.root, false);
    const before = repositoryFiles(workspace.root);
    const error = await initGenerator(tree, {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    const inTree: string[] = tree.listChanges().map((change: { path: string }) => change.path);
    const onDisk = changedFiles(before, repositoryFiles(workspace.root));
    return { error, changed: [...new Set([...inTree, ...onDisk])].sort() };
  }

  /** The error for `detail`, as init words it. */
  function expectUnsupportedNx(error: unknown, detail: string): void {
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(
      "nx-rust was not added to nx.json: it could not check the project graph.",
    );
    expect(message).toContain(
      `nx-rust cannot check this repository with the installed Nx ${nxVersion}: ${detail}.`,
    );
    // From the peer dependency range on nx in the package.
    expect(message).toContain("This version of @convesoft/nx-rust supports Nx 24.");
    expect(message).toContain(
      `Use a supported Nx version, or a version of @convesoft/nx-rust that supports the installed Nx ${nxVersion}.`,
    );
    expect(message).toContain("nx.json is unchanged.");
  }

  // The positive control.
  it(
    "registers the plugin when the internals are there and their results have the expected shape",
    async () => {
      const { error, changed } = await initWith();

      expect(error).toBeUndefined();
      expect(changed).toEqual(["nx.json"]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when LoadedNxPlugin is missing",
    async () => {
      const { error, changed } = await initWith({
        internals: (internals) => ({ ...internals, LoadedNxPlugin: undefined }),
      });

      expectUnsupportedNx(
        error,
        "LoadedNxPlugin from nx/src/devkit-internals is not a constructor",
      );
      expect(changed).toEqual([]);
      expect(workspace.cargoCalls()).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when retrieveProjectConfigurations is missing",
    async () => {
      const { error, changed } = await initWith({
        internals: (internals) => ({ ...internals, retrieveProjectConfigurations: undefined }),
      });

      expectUnsupportedNx(
        error,
        "retrieveProjectConfigurations from nx/src/devkit-internals is not a function",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when the project configurations have another shape",
    async () => {
      const { error, changed } = await initWith({
        internals: (internals) => ({
          ...internals,
          retrieveProjectConfigurations: async () => ({ projects: {} }),
        }),
      });

      expectUnsupportedNx(
        error,
        "the result of retrieveProjectConfigurations from nx/src/devkit-internals has no matchingProjectFiles list of file paths",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when the project configurations have no projectRootMap",
    async () => {
      const { error, changed } = await initWith({
        internals: (internals) => ({
          ...internals,
          retrieveProjectConfigurations: async () => ({ projects: {}, matchingProjectFiles: [] }),
        }),
      });

      expectUnsupportedNx(
        error,
        "the result of retrieveProjectConfigurations from nx/src/devkit-internals has no projects and projectRootMap by project root",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when Nx's plugin loader is missing",
    async () => {
      const { error, changed } = await initWith({
        plugins: (plugins) => ({ ...plugins, getPluginsSeparated: undefined }),
      });

      expectUnsupportedNx(
        error,
        "getPluginsSeparated from nx/src/project-graph/plugins/get-plugins is not a function",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when Nx's plugin loader returns another shape",
    async () => {
      const { error, changed } = await initWith({
        plugins: (plugins) => ({ ...plugins, getPluginsSeparated: async () => [] }),
      });

      expectUnsupportedNx(
        error,
        "the result of getPluginsSeparated from nx/src/project-graph/plugins/get-plugins is not one specified plugin per entry and a list of default plugins",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when the files of the repository cannot be read",
    async () => {
      const { error, changed } = await initWith({
        files: (files) => ({ ...files, retrieveWorkspaceFiles: undefined }),
      });

      expectUnsupportedNx(
        error,
        "retrieveWorkspaceFiles from nx/src/project-graph/utils/retrieve-workspace-files is not a function",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops before writing when the files of the repository come in another shape",
    async () => {
      const { error, changed } = await initWith({
        files: (files) => ({ ...files, retrieveWorkspaceFiles: async () => ({ fileMap: {} }) }),
      });

      expectUnsupportedNx(
        error,
        "the result of retrieveWorkspaceFiles from nx/src/project-graph/utils/retrieve-workspace-files has no fileMap with projectFileMap and nonProjectFiles",
      );
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );
});
