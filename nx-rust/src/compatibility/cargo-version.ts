import { spawnSync } from "node:child_process";
import { runCargoForGraph } from "../cargo/run-cargo";
import { messageOf } from "../common";

export const minimumCargo = { major: 1, minor: 91 };

const minimum = `${minimumCargo.major}.${minimumCargo.minor}`;

export interface CargoMajorMinor {
  major: number;
  minor: number;
}

export function parseCargoVersion(output: string): CargoMajorMinor | undefined {
  const match = /^cargo (\d+)\.(\d+)/.exec(output);
  return match === null ? undefined : { major: Number(match[1]), minor: Number(match[2]) };
}

export function cargoVersionAtLeast(version: CargoMajorMinor, min: CargoMajorMinor): boolean {
  return version.major > min.major || (version.major === min.major && version.minor >= min.minor);
}

export class UnsupportedCargoError extends Error {
  constructor(
    readonly found: { version: string } | { failure: string },
    readonly toolchain?: string,
  ) {
    super(
      "version" in found
        ? `cargo is ${found.version}, and nx-rust needs Cargo ${minimum} or later`
        : `cargo is older than ${minimum}, and nx-rust needs Cargo ${minimum} or later`,
    );
    this.name = "UnsupportedCargoError";
  }

  messageFor(subject: string): string {
    const { found } = this;
    const parsed = "version" in found ? parseCargoVersion(found.version) : undefined;
    if ("version" in found && parsed !== undefined && cargoVersionAtLeast(parsed, minimumCargo)) {
      return [
        `nx-rust could not read ${subject}: ${found.version} printed a \`cargo metadata\` report without build_directory, which every Cargo from ${minimum} on reports.`,
        "Please report this at https://github.com/convesoft/nx-rust/issues together with the output of `cargo --version` and `cargo metadata --no-deps --format-version 1` in that folder.",
      ].join("\n");
    }
    return [
      "version" in found
        ? `nx-rust needs Cargo ${minimum} or later, but the cargo that reads ${subject} is ${found.version}.`
        : `nx-rust needs Cargo ${minimum} or later, but the cargo that reads ${subject} is older: its \`cargo metadata\` report has no build_directory, which Cargo reports from ${minimum} on. \`cargo --version\` failed: ${found.failure}.`,
      this.toolchain
        ? `The environment sets RUSTUP_TOOLCHAIN=${this.toolchain}. Set RUSTUP_TOOLCHAIN to a toolchain with Cargo ${minimum} or later, or remove the override.`
        : `Update that toolchain, for example with \`rustup update\`, or pin Rust ${minimum} or later in the rust-toolchain.toml that chooses it.`,
    ].join("\n");
  }
}

// Stable Cargo reports build_directory from 1.91 on, letting callers skip `cargo --version`.
function hasBuildDirectory(report: { build_directory?: unknown }): boolean {
  return typeof report.build_directory === "string";
}

// Without a report, probe only when RUSTUP_TOOLCHAIN selects a toolchain.
// @mara implements REQ-COMPATIBILITY
// @mara implements REQ-DIAGNOSTICS
export function checkTaskCargo(
  cwd: string,
  env: NodeJS.ProcessEnv,
  report?: { build_directory?: unknown },
): void {
  if (report === undefined ? !env.RUSTUP_TOOLCHAIN : hasBuildDirectory(report)) {
    return;
  }
  const run = spawnSync("cargo", ["--version"], { cwd, env, encoding: "utf8" });
  if (run.status !== 0) {
    // With no metadata to show that Cargo is old, let Cargo explain the failure.
    if (report === undefined) {
      return;
    }
    const failure =
      run.error?.message || run.stderr?.trim() || `cargo exited with status ${run.status}`;
    throw new UnsupportedCargoError({ failure }, env.RUSTUP_TOOLCHAIN);
  }
  const version = run.stdout.trim();
  const parsed = parseCargoVersion(version);
  if (report !== undefined || parsed === undefined || !cargoVersionAtLeast(parsed, minimumCargo)) {
    throw new UnsupportedCargoError({ version }, env.RUSTUP_TOOLCHAIN);
  }
}

// @mara implements REQ-COMPATIBILITY
export async function checkCargoReport(
  report: { build_directory?: unknown },
  cwd: string,
): Promise<void> {
  if (hasBuildDirectory(report)) {
    return;
  }
  let found: UnsupportedCargoError["found"];
  try {
    found = { version: (await runCargoForGraph(["--version"], cwd)).trim() };
  } catch (error) {
    found = { failure: messageOf(error) };
  }
  throw new UnsupportedCargoError(found);
}
