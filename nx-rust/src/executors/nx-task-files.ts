import type { ExecutorContext } from "@nx/devkit";
import {
  loadHashPlanInspector,
  loadWorkspaceContext,
  NxBridgeError,
  type NxHashPlanInspector,
} from "../compatibility/nx-bridge";

export interface NxTaskFiles {
  inputFiles: ReadonlySet<string>;
  filesBelow(folder: string): string[];
}

export class NxTaskFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NxTaskFilesError";
  }
}

export function toTaskFilesError(error: NxBridgeError): NxTaskFilesError {
  const { failure } = error;
  return new NxTaskFilesError(
    failure.kind === "load"
      ? `${failure.module} cannot be loaded from the installed Nx (${failure.reason})`
      : `the installed Nx lacks ${failure.exportName} in ${failure.module}`,
  );
}

export interface NxTaskFileParts {
  Inspector: new (...args: unknown[]) => NxHashPlanInspector;
  glob: (workspaceRoot: string, globs: string[]) => unknown;
  /** Only affected-test selection needs a reset in its long-lived batch process. */
  reset: () => void;
}

function wrapBridge<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof NxBridgeError) throw toTaskFilesError(error);
    throw error;
  }
}

/** Load Nx's task matcher and workspace globber for the build input check. */
// @mara implements REQ-BUILD-INPUT-CHECK
export function nxTaskFileParts(workspaceRoot: string): NxTaskFileParts {
  return wrapBridge(() => ({
    Inspector: loadHashPlanInspector(workspaceRoot).HashPlanInspector,
    glob: loadWorkspaceContext(workspaceRoot, ["globWithWorkspaceContextSync"])
      .globWithWorkspaceContextSync,
    reset: () => resetNxWorkspaceContext(workspaceRoot),
  }));
}

/** Load reset only when requested; a private build scan never needs it. */
export function resetNxWorkspaceContext(workspaceRoot: string): void {
  wrapBridge(() => {
    loadWorkspaceContext(workspaceRoot, ["resetWorkspaceContext"]).resetWorkspaceContext();
  });
}

export async function nxTaskFiles(
  { Inspector, glob }: NxTaskFileParts,
  context: Pick<
    ExecutorContext,
    | "root"
    | "projectGraph"
    | "nxJsonConfiguration"
    | "projectName"
    | "targetName"
    | "configurationName"
  >,
): Promise<NxTaskFiles> {
  const project = context.projectName ?? "";
  const target = context.targetName ?? "";
  if (context.projectGraph === undefined) {
    throw new NxTaskFilesError("Nx gave the executor no project graph");
  }
  const inspector = new Inspector(context.projectGraph, context.root, context.nxJsonConfiguration);
  if (typeof inspector.init !== "function" || typeof inspector.inspectTaskInputs !== "function") {
    throw new NxTaskFilesError(
      "HashPlanInspector of the installed Nx lacks init or inspectTaskInputs",
    );
  }
  await inspector.init();
  const configuration = context.configurationName || undefined;
  const inputs = inspector.inspectTaskInputs(
    { project, target, ...(configuration ? { configuration } : {}) },
    {},
    {},
    true,
  );
  const id = [project, target, configuration].filter((part) => part !== undefined).join(":");
  const candidates = Object.keys(inputs ?? {}).filter(
    (key) => key === `${project}:${target}` || key.startsWith(`${project}:${target}:`),
  );
  const key = id in (inputs ?? {}) ? id : candidates.length === 1 ? candidates[0] : id;
  const files = inputs?.[key]?.files;
  if (!isPathList(files)) {
    throw new NxTaskFilesError(
      `the inputs that HashPlanInspector of the installed Nx gives for ${id} hold no list of files`,
    );
  }
  // List workspace files lazily only when Cargo records a directory.
  let repositoryFiles: string[] | undefined;
  return {
    inputFiles: new Set(files),
    filesBelow(folder) {
      if (repositoryFiles === undefined) {
        const all = glob(context.root, ["**/*"]);
        if (!isPathList(all)) {
          throw new NxTaskFilesError(
            "globWithWorkspaceContextSync of the installed Nx gives no list of file paths",
          );
        }
        repositoryFiles = all;
      }
      return folder === ""
        ? [...repositoryFiles]
        : repositoryFiles.filter((file) => file.startsWith(`${folder}/`));
    },
  };
}

/** Warning for users who explicitly opted into an unsupported newer Nx major. */
// @mara implements REQ-DIAGNOSTICS
export function skippedCheckWarning(task: string, error: NxTaskFilesError): string {
  return `nx-rust: ${task}: the build input check did not run, because ${error.message}, so Nx caches the result without it. Use an Nx version that @convesoft/nx-rust supports, or a version of @convesoft/nx-rust that supports the installed one.`;
}

const isPathList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((path) => typeof path === "string");
