import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { nameRecords } from "../src/executors/build-records";
import {
  expectStatus,
  type FileChanges,
  HARNESS_TIMEOUT,
  inFixture,
  runNx,
  taskCalls,
  wasmTargetInstalled,
} from "./harness";

const wasm = "wasm32-unknown-unknown";

describe("ordinary build outputs", () => {
  const nativeLibrary = process.platform === "darwin" ? "libcore_lib.dylib" : "libcore_lib.so";
  const library: FileChanges = {
    "rust/crates/core/Cargo.toml": (manifest) =>
      `${manifest}\n[lib]\ncrate-type = ["cdylib", "rlib"]\n`,
  };
  const binary: FileChanges = {
    "rust/crates/cli/Cargo.toml": (manifest) =>
      `${manifest}\n[[bin]]\nname = "my-cli"\npath = "src/main.rs"\n`,
  };

  // @mara verifies REQ-CACHE-OUTPUTS
  // @mara verifies ADR-RESULTS-ONLY-CACHE
  it.each([
    {
      project: "core-lib",
      files: library,
      triple: "",
      file: nativeLibrary,
      record: "libcore_lib.d",
    },
    { project: "cli", files: binary, triple: "", file: "my-cli", record: "my-cli.d" },
    ...(wasmTargetInstalled()
      ? [
          {
            project: "core-lib",
            files: library,
            triple: wasm,
            file: "core_lib.wasm",
            record: "core_lib.d",
          },
          { project: "cli", files: binary, triple: wasm, file: "my-cli.wasm", record: "my-cli.d" },
        ]
      : []),
  ])(
    "restores $file without its dependency record",
    async ({ project, files, triple, file, record }) => {
      await inFixture("crate-shapes", files, async (workspace) => {
        const args = ["run", `${project}:build`];
        if (triple) {
          args.push(`--targetTriple=${triple}`);
        }
        expectStatus(await runNx(workspace, args), 0);
        const folder = join(workspace.root, "rust/target", triple, "debug");
        const artifact = join(folder, file);
        const before = readFileSync(artifact);
        rmSync(artifact);
        const dependency = join(folder, record);
        rmSync(dependency);
        workspace.cargo.clear();

        const hit = await runNx(workspace, args);
        expectStatus(hit, 0);
        expect(taskCalls(workspace)).toEqual([]);
        expect(hit.output).toMatch(new RegExp(`nx run ${project}:build.*\\s+\\[local cache\\]`));
        expect(readFileSync(artifact).equals(before)).toBe(true);
        expect(existsSync(dependency)).toBe(false);
      });
    },
    HARNESS_TIMEOUT,
  );

  const sharedLibrary: FileChanges = {
    "rust/crates/internal/Cargo.toml": (manifest) =>
      `${manifest}\n[lib]\nname = "cli"\ncrate-type = ["cdylib", "rlib"]\n\n[package.metadata.nx]\nartifacts = ["wasm"]\n`,
  };
  const collision: FileChanges = {
    ...sharedLibrary,
    "shared/input.txt": "undeclared",
    "rust/crates/cli/src/main.rs":
      'fn main() { println!("{}", include_str!("../../../../shared/input.txt")); }',
  };

  // @mara verifies ADR-TEST-AFTER-BUILD
  // @mara verifies REQ-CACHE-OUTPUTS
  it(
    "runs native integration tests when only the wasm executable is shared",
    async () => {
      await inFixture(
        "crate-shapes",
        {
          ...sharedLibrary,
          "rust/crates/cli/tests/run.rs":
            '#[test] fn runs() { assert!(std::process::Command::new(env!("CARGO_BIN_EXE_cli")).status().unwrap().success()); }',
        },
        async (workspace) => {
          const { projects } = await workspace.graph();
          expect(projects.cli.targets.test.cache).toBe(true);
          expect(projects.cli.targets.test.dependsOn).toContainEqual({ target: "build" });
          expectStatus(await runNx(workspace, ["run", "cli:test"]), 0);
        },
      );
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BUILD-INPUT-CHECK
  // @mara verifies REQ-CACHE-OUTPUTS
  it(
    "skips only the wasm record shared with another crate's binary",
    async () => {
      await inFixture("crate-shapes", collision, async (workspace) => {
        const { projects } = await workspace.graph();
        const records = (crate: string, targetTriple?: string, target = "build") => {
          const source = projects[crate].targets[target].metadata.cargo.records;
          return nameRecords(source, crate, { targetTriple }, {}, "target", workspace.root).map(
            ({ path }) => path,
          );
        };
        expect(records("internal", wasm)).toEqual([`target/${wasm}/debug/libcli.d`]);
        expect(records("cli", wasm)).toEqual([]);
        expect(records("internal", wasm, "wasm-build")).toEqual([
          `target/${wasm}/debug/cli.d`,
          `target/${wasm}/debug/libcli.d`,
        ]);
        expect(records("internal")).toEqual(["target/debug/libcli.d"]);
        expect(records("cli")).toEqual(["target/debug/cli.d"]);
        const targets = projects.internal.targets;
        expect(targets.build.cache).toBe(false);
        expect(projects.cli.targets.build.cache).toBe(false);
        expect(targets.build.metadata.cargo.uncached).toContain("cli.wasm");
        expect(targets["wasm-build"].cache).toBe(true);
        expect(targets["wasm-build"].metadata.cargo.sharedLibrary).toBeUndefined();

        const native = await runNx(workspace, ["run", "cli:build"]);
        expectStatus(native, 1);
        expect(native.output).toContain("The crate cli read:");
        expect(native.output).toContain("shared/input.txt");
      });
    },
    HARNESS_TIMEOUT,
  );

  if (wasmTargetInstalled()) {
    // @mara verifies REQ-BUILD-INPUT-CHECK
    it(
      "leaves the shared cli.d unread after Cargo writes it for wasm",
      async () => {
        await inFixture("crate-shapes", collision, async (workspace) => {
          const built = await runNx(workspace, ["run", "cli:build", `--targetTriple=${wasm}`]);
          expectStatus(built, 0);
          expect(existsSync(join(workspace.root, "rust/target", wasm, "debug/cli.d"))).toBe(true);
        });
      },
      HARNESS_TIMEOUT,
    );
  }
});
