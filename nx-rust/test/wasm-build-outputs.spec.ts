import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  expectStatus,
  type FileChanges,
  HARNESS_TIMEOUT,
  inFixture,
  runNx,
  taskCalls,
} from "./harness";

describe("ordinary build outputs", () => {
  const nativeLibrary = process.platform === "darwin" ? "libcore_lib.dylib" : "libcore_lib.so";
  const library: FileChanges = {
    "rust/crates/core/Cargo.toml": (manifest) =>
      `${manifest}\n[lib]\ncrate-type = ["cdylib", "rlib"]\n`,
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
});
