import { spawnSync } from "node:child_process";
import { checkTaskCargo } from "../compatibility/cargo-version";
import type { CargoMetadata, CargoPackage } from "./metadata";

/** Cargo could not report the members of a workspace, such as with their package ID specifications. */
export class PackageSpecReportError extends Error {
  constructor(
    message: string,
    /** What cargo wrote to standard error. */
    readonly stderr: string,
  ) {
    super(message);
    this.name = "PackageSpecReportError";
  }
}

/**
 * The package ID specification of each member of the Cargo workspace whose
 * root folder is `workspaceRoot`, by package name, as cargo gives it to a
 * command that starts there with `env`: the `id` of the
 * member in the `cargo metadata --format-version 1 --no-deps` report, which
 * is what `cargo pkgid` prints for the member's manifest, such as
 * `path+file:///repo/rust/crates/core#core-lib@0.1.0`.
 *
 * The report lists the members only, whose package names cargo keeps
 * distinct, so the name identifies the entry. Cargo starts in the folder
 * without `--manifest-path`, as the task's own command does: the
 * specification holds the path through which cargo reached the workspace,
 * and a specification asked through another path, such as a symbolic link,
 * matches no package there. With `--no-deps`
 * cargo needs no network and neither needs nor writes `Cargo.lock`, which
 * `cargo pkgid` needs.
 *
 * @param env The whole environment of the task's command, also where rustup
 *   may install a toolchain for it, as for the command itself.
 * @throws {PackageSpecReportError} When cargo cannot be started, fails or
 *   prints no report.
 */
// @mara implements REQ-INFERRED-TARGETS
export function memberSpecs(workspaceRoot: string, env: NodeJS.ProcessEnv): Map<string, string> {
  const specs = new Map<string, string>();
  for (const pkg of workspaceReport(workspaceRoot, env).packages) {
    if (typeof pkg?.name === "string" && typeof pkg.id === "string") {
      specs.set(pkg.name, pkg.id);
    }
  }
  return specs;
}

/**
 * The members of the Cargo workspace whose root folder is `workspaceRoot`,
 * by package name, from the same report as {@link memberSpecs}: each with
 * its `id`, the package ID specification, and the targets, features and
 * dependencies that the report lists. A group of several crates reads from
 * it which of each crate's targets its cargo command builds.
 *
 * @throws {PackageSpecReportError} When cargo cannot be started, fails or
 *   prints no report.
 */
export function memberPackages(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Map<string, CargoPackage> {
  const members = new Map<string, CargoPackage>();
  for (const pkg of workspaceReport(workspaceRoot, env).packages) {
    if (typeof pkg?.name === "string" && typeof pkg.id === "string") {
      members.set(pkg.name, pkg);
    }
  }
  return members;
}

/**
 * The `cargo metadata --format-version 1 --no-deps` report of the Cargo
 * workspace whose root folder is `workspaceRoot`, from a cargo started in
 * that folder with `env`, as a task's own command starts there. With `--no-deps` cargo
 * needs no network and neither
 * needs nor writes `Cargo.lock`.
 *
 * @throws {PackageSpecReportError} When cargo cannot be started, fails or
 *   prints no report with packages.
 * @throws {UnsupportedCargoError} When the task uses an unsupported Cargo.
 */
export function workspaceReport(workspaceRoot: string, env: NodeJS.ProcessEnv): CargoMetadata {
  const run = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
    cwd: workspaceRoot,
    env,
    encoding: "utf8",
    // The report lists every member with its targets and dependencies.
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.error !== undefined) {
    const code = (run.error as NodeJS.ErrnoException).code;
    throw new PackageSpecReportError(
      code === "ENOENT" ? `cargo was not found on PATH (${run.error.message})` : run.error.message,
      "",
    );
  }
  if (run.status !== 0) {
    // An older Cargo can reject the manifest before it prints a report.
    if (run.status === 101) {
      checkTaskCargo(workspaceRoot, env);
    }
    throw new PackageSpecReportError(
      run.signal ? `cargo was stopped by ${run.signal}` : `cargo exited with status ${run.status}`,
      run.stderr,
    );
  }
  let report: Partial<CargoMetadata>;
  try {
    report = JSON.parse(run.stdout) as Partial<CargoMetadata>;
  } catch {
    report = {};
  }
  if (!Array.isArray(report?.packages)) {
    throw new PackageSpecReportError("cargo printed no report with packages", run.stderr);
  }
  checkTaskCargo(workspaceRoot, env, report);
  return report as CargoMetadata;
}
