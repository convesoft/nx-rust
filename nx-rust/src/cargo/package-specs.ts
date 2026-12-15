import { checkTaskCargo } from "../compatibility/cargo-version";
import { type CargoMetadata, type CargoPackage, runMetadataSync } from "./metadata";

export class PackageSpecReportError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "PackageSpecReportError";
  }
}

// @mara implements REQ-INFERRED-TARGETS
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

// Starts in workspaceRoot without --manifest-path so package IDs match task commands across symlinks.
export function workspaceReport(workspaceRoot: string, env: NodeJS.ProcessEnv): CargoMetadata {
  const { report, stderr } = runMetadataSync(
    ["metadata", "--format-version", "1", "--no-deps"],
    workspaceRoot,
    env,
    (message, err) => new PackageSpecReportError(message, err),
    (status) => {
      // An older Cargo can reject the manifest before it prints a report.
      if (status === 101) {
        checkTaskCargo(workspaceRoot, env);
      }
    },
  );
  if (!Array.isArray(report?.packages)) {
    throw new PackageSpecReportError("cargo printed no report with packages", stderr);
  }
  checkTaskCargo(workspaceRoot, env, report);
  return report as CargoMetadata;
}
