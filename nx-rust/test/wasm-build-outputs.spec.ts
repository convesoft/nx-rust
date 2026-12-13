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

describe("ordinary build of a cdylib", () => {
  // @mara verifies REQ-CACHE-OUTPUTS
  // @mara verifies ADR-RESULTS-ONLY-CACHE
  it.each([
    ["", process.platform === "darwin" ? "libcore_lib.dylib" : "libcore_lib.so", "libcore_lib.d"],
    ...(wasmTargetInstalled() ? [[wasm, "core_lib.wasm", "core_lib.d"]] : []),
  ])(
    "restores the deleted library in target/%s without its dependency record",
    async (triple, file, record) => {
      await inFixture(
        "crate-shapes",
        {
          "rust/crates/core/Cargo.toml": (manifest) =>
            `${manifest}\n[lib]\ncrate-type = ["cdylib", "rlib"]\n`,
        },
        async (workspace) => {
          const args = ["run", "core-lib:build"];
          if (triple) {
            args.push(`--targetTriple=${triple}`);
          }
          expectStatus(await runNx(workspace, args), 0);
          const folder = join(workspace.root, "rust/target", triple, "debug");
          const library = join(folder, file);
          const before = readFileSync(library);
          rmSync(library);
          rmSync(join(folder, record));
          workspace.cargo.clear();

          const hit = await runNx(workspace, args);
          expectStatus(hit, 0);
          expect(taskCalls(workspace)).toEqual([]);
          expect(readFileSync(library).equals(before)).toBe(true);
          expect(hit.output).toMatch(/nx run core-lib:build.*\s+\[local cache\]/);
          expect(existsSync(join(folder, record))).toBe(false);
        },
      );
    },
    HARNESS_TIMEOUT,
  );

  const collision: FileChanges = {
    "shared/input.txt": "undeclared",
    "rust/crates/cli/src/main.rs":
      'fn main() { println!("{}", include_str!("../../../../shared/input.txt")); }',
    "rust/crates/internal/Cargo.toml": (manifest) =>
      `${manifest}\n[lib]\nname = "cli"\ncrate-type = ["cdylib", "rlib"]\n\n[package.metadata.nx]\nartifacts = ["wasm"]\n`,
  };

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
