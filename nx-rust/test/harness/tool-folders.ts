import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Empty `PATH` and `CARGO_HOME` pair for testing missing/installed tool detection. */
export class ToolFolders {
  readonly base = mkdtempSync(join(tmpdir(), "nx-rust-tools-"));
  readonly path = join(this.base, "bin");
  readonly cargoHome = join(this.base, "cargo-home");

  constructor() {
    mkdirSync(this.path);
    mkdirSync(join(this.cargoHome, "bin"), { recursive: true });
  }

  env(): Record<string, string> {
    return { PATH: this.path, CARGO_HOME: this.cargoHome };
  }

  install(folder: string, name: string, output = ""): void {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
    chmodSync(file, 0o755);
  }

  remove(): void {
    rmSync(this.base, { recursive: true, force: true });
  }
}
