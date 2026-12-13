import { spawnSync } from "node:child_process";
import { runCargoForGraph } from "../cargo/run-cargo";

/** The oldest Cargo that the plugin supports (`REQ-COMPATIBILITY`). */
export const minimumCargo = { major: 1, minor: 91 };

const minimum = `${minimumCargo.major}.${minimumCargo.minor}`;

/** Cargo is too old or its metadata lacks a required field. */
export class UnsupportedCargoError extends Error {
  constructor(
    /** What `cargo --version` printed, or why it could not be run. */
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

  /**
   * The message for the report of `subject`, such as "the Cargo workspace of
   * rust/Cargo.toml": the version found, the version required and what to do.
   */
  messageFor(subject: string): string {
    const { found } = this;
    if ("version" in found && atLeastMinimum(found.version)) {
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

// Stable Cargo reports build_directory from 1.91 on. Both graph creation
// and tasks can skip the version query when their own report has it.
function hasBuildDirectory(report: { build_directory?: unknown }): boolean {
  return typeof report.build_directory === "string";
}

/**
 * Check Cargo in the task's environment, which can select a different
 * toolchain from graph creation. Without a report (fmt or an unreadable
 * manifest), probe only when RUSTUP_TOOLCHAIN selects a toolchain.
 */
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
  if (report !== undefined || !atLeastMinimum(version)) {
    throw new UnsupportedCargoError({ version }, env.RUSTUP_TOOLCHAIN);
  }
}

/**
 * Fails when `report`, a `cargo metadata` report that cargo produced in
 * `cwd`, comes from a Cargo older than 1.91.
 *
 * Only a report without `build_directory` needs a second call to name the
 * version in the error.
 *
 * @throws {UnsupportedCargoError} When the report has no `build_directory`.
 */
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
    found = { failure: error instanceof Error ? error.message : String(error) };
  }
  throw new UnsupportedCargoError(found);
}

// Whether `cargo --version` output such as "cargo 1.91.0 (ea2d97820 2025-10-10)"
// names 1.91 or later.
function atLeastMinimum(version: string): boolean {
  const match = /^cargo (\d+)\.(\d+)/.exec(version);
  if (match === null) {
    return false;
  }
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return (
    major > minimumCargo.major || (major === minimumCargo.major && minor >= minimumCargo.minor)
  );
}
