import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { wasmTriple } from "../../src/graph/wasm";
import { cargoToolFolder, testEnvironment } from "./environment";
import { fixturesDirectory } from "./fixtures";

export function lockedWasmBindgen(): string {
  const lockfile = readFileSync(join(fixturesDirectory, "wasm-packages/rust/Cargo.lock"), "utf8");
  const version = /name = "wasm-bindgen"\nversion = "([^"]+)"/.exec(lockfile)?.[1];
  if (version === undefined) {
    throw new Error("wasm-packages/rust/Cargo.lock locks no wasm-bindgen crate.");
  }
  return version;
}

export function wasmBindgenFolder(): string | undefined {
  const folder = cargoToolFolder("wasm-bindgen", "NX_RUST_TEST_WASM_BINDGEN");
  if (folder === undefined) {
    return undefined;
  }
  const run = spawnSync(join(folder, "wasm-bindgen"), ["--version"], { encoding: "utf8" });
  return run.stdout?.trim() === `wasm-bindgen ${lockedWasmBindgen()}` ? folder : undefined;
}

export function wasmTargetInstalled(): boolean {
  const run = spawnSync("rustc", ["--print", "sysroot"], {
    env: testEnvironment(),
    encoding: "utf8",
  });
  return run.status === 0 && existsSync(join(run.stdout.trim(), "lib", "rustlib", wasmTriple));
}

export function pathWithoutWasmBindgen(): string {
  return (testEnvironment().PATH ?? "")
    .split(delimiter)
    .filter((folder) => folder === "" || !existsSync(join(folder, "wasm-bindgen")))
    .join(delimiter);
}
