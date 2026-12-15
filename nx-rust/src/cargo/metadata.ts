import { spawnSync } from "node:child_process";
import { errorCode } from "../common";
import { checkCargoReport } from "../compatibility/cargo-version";
import { runCargoForGraph } from "./run-cargo";

/** Subset of `cargo metadata --format-version 1 --no-deps` JSON (absolute paths). */
export interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  workspace_root: string;
  target_directory: string;
  build_directory?: string;
  metadata: unknown;
}

export interface CargoPackage {
  id: string;
  name: string;
  version: string;
  manifest_path: string;
  dependencies: CargoDependency[];
  targets: CargoTarget[];
  features?: Record<string, string[]>;
  metadata: unknown;
  /** `null` when omitted, `[]` for `publish = false` or unversioned crates. */
  publish?: string[] | null;
}

export interface CargoTarget {
  name: string;
  kind: string[];
  "required-features"?: string[];
  test?: boolean;
  src_path?: string;
}

export interface CargoDependency {
  name: string;
  /** `null` for a normal dependency. */
  kind: "dev" | "build" | null;
  req: string;
  /** `null` for a path dependency. */
  source: string | null;
  path?: string;
  optional?: boolean;
  uses_default_features?: boolean;
  features?: string[];
  rename?: string | null;
  target?: string | null;
  registry?: string | null;
}

export function metadataArguments(manifest: string): string[] {
  return ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", manifest];
}

// @mara implements REQ-INFERRED-PROJECTS
// @mara implements ADR-METADATA-NO-DEPS
export async function requestMetadata(manifest: string, cwd: string): Promise<CargoMetadata> {
  const output = await runCargoForGraph(metadataArguments(manifest), cwd);
  const report = JSON.parse(output) as CargoMetadata;
  if (
    typeof report?.workspace_root !== "string" ||
    !Array.isArray(report.packages) ||
    !Array.isArray(report.workspace_members)
  ) {
    throw new SyntaxError("the output has no workspace_root, packages or workspace_members");
  }
  await checkCargoReport(report, cwd);
  return report;
}

export function runMetadataSync<E extends Error>(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  createError: (message: string, stderr: string) => E,
  onFailure?: (status: number | null) => void,
): { report: Partial<CargoMetadata>; stderr: string } {
  const run = spawnSync("cargo", args, {
    cwd: workspaceRoot,
    env,
    encoding: "utf8",
    // The report lists every member with its targets and dependencies.
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.error !== undefined) {
    throw createError(
      errorCode(run.error) === "ENOENT"
        ? `cargo was not found on PATH (${run.error.message})`
        : run.error.message,
      "",
    );
  }
  if (run.status !== 0) {
    onFailure?.(run.status);
    throw createError(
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
  return { report, stderr: run.stderr };
}
