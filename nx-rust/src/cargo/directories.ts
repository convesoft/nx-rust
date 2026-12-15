import { join } from "node:path";
import { metadataArguments, runMetadataSync } from "./metadata";

export interface CargoDirectories {
  artifact: string;
  build: string;
}

export const directoryVariableNames = [
  "CARGO_TARGET_DIR",
  "CARGO_BUILD_TARGET_DIR",
  "CARGO_HOME",
] as const;

export function directoryVariables(env: NodeJS.ProcessEnv): Record<string, string> {
  const set: Record<string, string> = {};
  for (const name of directoryVariableNames) {
    const value = env[name];
    if (value !== undefined) {
      set[name] = value;
    }
  }
  return set;
}

export class DirectoryReportError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "DirectoryReportError";
  }
}

// @mara implements REQ-CARGO-UNCHANGED
export function reportedDirectories(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): CargoDirectories {
  const { report, stderr } = runMetadataSync(
    metadataArguments(join(workspaceRoot, "Cargo.toml")),
    workspaceRoot,
    env,
    (message, err) => new DirectoryReportError(message, err),
  );
  if (typeof report?.target_directory !== "string") {
    throw new DirectoryReportError("cargo printed no report with a target_directory", stderr);
  }
  return {
    artifact: report.target_directory,
    build:
      typeof report.build_directory === "string" ? report.build_directory : report.target_directory,
  };
}
