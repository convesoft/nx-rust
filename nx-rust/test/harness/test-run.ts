import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Prefixed with `NX_` so `testEnvironment` strips them from child commands.
const runFolderVariable = "NX_RUST_TEST_RUN_FOLDER";
const socketFolderVariable = "NX_RUST_TEST_RUN_SOCKETS";

/** Creates run-shared temp dir and short `XDG_RUNTIME_DIR` socket dir (Unix socket path limits). */
export function startTestRun(): void {
  process.env[runFolderVariable] = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-test-run-")));
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime) {
    try {
      process.env[socketFolderVariable] = mkdtempSync(join(runtime, "nx-rust-"));
    } catch {
      // Not writable: Nx keeps sockets in its own default folder.
    }
  }
}

export function endTestRun(): void {
  for (const variable of [runFolderVariable, socketFolderVariable]) {
    const folder = process.env[variable];
    if (folder) rmSync(folder, { recursive: true, force: true });
    delete process.env[variable];
  }
}

export function testRunFolder(): string | undefined {
  return process.env[runFolderVariable] || undefined;
}

export function testRunSocketFolder(): string | undefined {
  return process.env[socketFolderVariable] || undefined;
}
