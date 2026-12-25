import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCargoForGraph } from "../src/cargo/run-cargo";
import {
  CargoCallWithEnv,
  CargoWrapper,
  cargoProbeProject,
  expectStatus,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  installProbeExecutor,
  loadFixtureGraph,
  testEnvironment,
} from "./harness";

// Checks the graph-creation cases of a missing pinned toolchain:
// graph creation runs cargo with RUSTUP_AUTO_INSTALL=0, so that rustup fails
// instead of installing a toolchain (ADR-GRAPH-NO-TOOLCHAIN-INSTALL).
//
// Every command that could meet a pin of the missing toolchain runs with the
// harness's RUSTUP_AUTO_INSTALL=0, so that a failure cannot download it. The
// checks that remove the variable from the environment pin nothing that is
// missing.

/** A toolchain that the tests pin and never install. */
const missingToolchain = "1.92.0";

const pin = `[toolchain]\nchannel = "${missingToolchain}"\n`;

/** The toolchains that rustup has, or `undefined` without rustup. */
function installedToolchains(): string[] | undefined {
  const result = spawnSync("rustup", ["toolchain", "list", "--quiet"], {
    cwd: tmpdir(),
    env: testEnvironment(),
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.split("\n").filter((line) => line !== "") : undefined;
}

// Only rustup reads toolchain files, and the checks need missingToolchain to
// be missing. CI has rustup without it.
const toolchains = installedToolchains();
const describeWithRustup =
  process.env.CI ||
  (toolchains !== undefined &&
    !toolchains.some((toolchain) => toolchain.startsWith(`${missingToolchain}-`)))
    ? describe
    : describe.skip;

/** A call of graph creation, as the wrapper records it with the plugin's setting. */
function metadataCall(cwd: string, manifest: string): CargoCallWithEnv {
  return {
    cwd,
    args: [
      "metadata",
      "--format-version",
      "1",
      "--no-deps",
      "--manifest-path",
      `{workspaceRoot}/${manifest}`,
    ],
    env: { RUSTUP_AUTO_INSTALL: "0" },
  };
}

// The vendored-crate fixture reads vendor/parser and vendor/lexer as path
// dependencies without a project, from the workspace in rust/.
const vendoredCrateCalls = [
  metadataCall("rust", "rust/Cargo.toml"),
  metadataCall("rust", "vendor/parser/Cargo.toml"),
  metadataCall("rust", "vendor/lexer/Cargo.toml"),
];

describeWithRustup("graph creation with a pinned toolchain that is not installed", () => {
  it(
    "fails with rustup's message, naming the toolchain and the workspace, and installs nothing",
    async () => {
      const loading = loadFixtureGraph("subfolder-workspace", {
        files: { "rust/rust-toolchain.toml": pin },
      });

      await expect(loading).rejects.toThrow(GraphCreationError);
      await expect(loading).rejects.toThrow(
        /`cargo metadata` failed for the Cargo workspace of rust\/Cargo\.toml/,
      );
      // rustup's message, which names the toolchain with its host triple.
      await expect(loading).rejects.toThrow(/toolchain '1\.92\.0-[^']+' is not installed/);
      await expect(loading).rejects.toThrow(
        "Fix what cargo reports, so that `cargo metadata --no-deps` succeeds in rust.",
      );
      expect(installedToolchains()).toEqual(toolchains);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "succeeds when only a member and a path dependency pin it, with every cargo call in the workspace's root folder",
    async () => {
      const workspace = FixtureWorkspace.create("vendored-crate", {
        "rust/crates/app/rust-toolchain.toml": pin,
        "vendor/parser/rust-toolchain.toml": pin,
      });
      try {
        // The positive control: in each pinned folder, cargo fails.
        for (const folder of ["rust/crates/app", "vendor/parser"]) {
          const direct = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
            cwd: join(workspace.root, folder),
            env: testEnvironment(),
            encoding: "utf8",
          });
          expectStatus(direct, "nonzero");
          expect(direct.stderr).toContain("is not installed");
        }

        const graph = await workspace.graph();

        expect(Object.keys(graph.projects)).toEqual(expect.arrayContaining(["app", "lib"]));
        expect(workspace.cargo.callsWithEnv(workspace.root)).toEqual(vendoredCrateCalls);
        expect(installedToolchains()).toEqual(toolchains);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("RUSTUP_AUTO_INSTALL for graph-time cargo", () => {
  // @mara verifies ADR-GRAPH-NO-TOOLCHAIN-INSTALL
  it(
    "is set on every cargo call of graph creation when Nx's environment lacks it, and not on a task's cargo",
    async () => {
      const workspace = FixtureWorkspace.create("vendored-crate", {
        "probe/project.json": cargoProbeProject("probe"),
      });
      try {
        installProbeExecutor(workspace.root);

        const { status, output } = await workspace.nx(
          ["run", "probe:probe-executor", "--skip-nx-cache", "--output-style=static"],
          { RUSTUP_AUTO_INSTALL: undefined },
        );

        expectStatus({ status, output }, 0);
        const calls = workspace.cargo.callsWithEnv(workspace.root);
        const taskCalls = calls.filter((call) => call.cwd === "probe");
        // The task's cargo is the positive control that the wrapper records
        // an unset variable.
        expect(taskCalls).toEqual([
          { cwd: "probe", args: ["--version"], env: { RUSTUP_AUTO_INSTALL: null } },
        ]);
        expect(calls.filter((call) => call.cwd !== "probe")).toEqual(vendoredCrateCalls);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies ADR-GRAPH-NO-TOOLCHAIN-INSTALL
  it(
    "is set for cargo's process only, not in the plugin's",
    async () => {
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-run-cargo-")));
      const savedEnvironment = process.env;
      try {
        const cargo = CargoWrapper.install(join(directory, "wrapper"));
        process.env = cargo.environment(testEnvironment({ RUSTUP_AUTO_INSTALL: undefined }));

        const output = await runCargoForGraph(["--version"], directory);

        expect(output).toMatch(/^cargo \d+\.\d+\.\d+/);
        expect(cargo.callsWithEnv(directory)).toEqual([
          { cwd: ".", args: ["--version"], env: { RUSTUP_AUTO_INSTALL: "0" } },
        ]);
        expect(process.env.RUSTUP_AUTO_INSTALL).toBeUndefined();
      } finally {
        process.env = savedEnvironment;
        rmSync(directory, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT,
  );
});
