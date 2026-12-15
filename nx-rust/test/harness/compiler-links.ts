import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnvironment } from "./environment";

export type ToolchainProgram = "rustc" | "rustdoc";

export function toolchainProgram(program: ToolchainProgram, toolchain?: string): string {
  const result = spawnSync(
    "rustup",
    ["which", program, ...(toolchain === undefined ? [] : ["--toolchain", toolchain])],
    // Run in tmpdir so no workspace rust-toolchain file overrides the default.
    { cwd: tmpdir(), env: testEnvironment(), encoding: "utf8" },
  );
  const path = result.stdout?.trim();
  if (result.status !== 0 || !path) {
    throw new Error(
      `rustup which ${program} failed for ${toolchain ?? "the default toolchain"}:\n${result.stderr ?? result.error?.message}`,
    );
  }
  return path;
}

export function programVersion(program: string): string {
  const result = spawnSync(program, ["-V"], { env: testEnvironment(), encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${program} -V failed:\n${result.stderr ?? result.error?.message}`);
  }
  return result.stdout.trim();
}

/** Stable symlink paths (`rustc`, `rustdoc`) that can be retargeted to another toolchain to simulate `rustup update`. */
export class CompilerLinks {
  private constructor(readonly folder: string) {}

  static create(toolchain?: string): CompilerLinks {
    const links = new CompilerLinks(mkdtempSync(join(tmpdir(), "nx-rust-compilers-")));
    try {
      links.point(toolchain);
    } catch (error) {
      links.remove();
      throw error;
    }
    return links;
  }

  get rustc(): string {
    return join(this.folder, "rustc");
  }

  get rustdoc(): string {
    return join(this.folder, "rustdoc");
  }

  point(toolchain?: string): void {
    for (const program of ["rustc", "rustdoc"] as const) {
      const target = toolchainProgram(program, toolchain);
      rmSync(join(this.folder, program), { force: true });
      symlinkSync(target, join(this.folder, program));
    }
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}
