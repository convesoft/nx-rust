import type { ExecutorContext } from "@nx/devkit";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nxVerdictFor } from "../compatibility/nx-version";
import { type BuildInputCheck, checkBuildInputs } from "./input-check";
import {
  nxTaskFileParts,
  nxTaskFiles,
  NxTaskFilesError,
  skippedCheckWarning,
} from "./nx-task-files";

type Scan = Pick<ExecutorContext, "root" | "projectGraph" | "nxJsonConfiguration"> & {
  tasks: (Pick<ExecutorContext, "projectName" | "targetName" | "configurationName"> & {
    check: BuildInputCheck;
  })[];
};

type Result = { kind: "passed" } | { kind: "failed" | "warning"; message: string };

function failed(check: BuildInputCheck, error: unknown): Result {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    kind: "failed",
    message: `${check.task}: the build input check failed (${reason}). Fix the inspection error and rerun the build so Nx can cache a verified result.`,
  };
}

async function inspect({ tasks, ...workspace }: Scan): Promise<Result[]> {
  return Promise.all(
    tasks.map(async ({ check, ...task }): Promise<Result> => {
      try {
        const failure = await checkBuildInputs(check, workspace.root, () =>
          nxTaskFiles(nxTaskFileParts(workspace.root), { ...workspace, ...task }),
        );
        return failure === undefined ? { kind: "passed" } : { kind: "failed", message: failure };
      } catch (error) {
        // Nx's directory error points at a setting we supply in the child.
        // The user controls its parent through TMPDIR.
        const directory = process.env.NX_WORKSPACE_DATA_DIRECTORY;
        if (directory && error instanceof Error && error.message.includes(directory)) {
          return failed(
            check,
            `Nx could not use the private scan directory under ${tmpdir()}. Set TMPDIR to a private directory you own outside the repository and check the ownership and permissions of its parent directories`,
          );
        }
        if (
          error instanceof NxTaskFilesError &&
          nxVerdictFor(workspace.root, process.env).kind === "warning"
        ) {
          return { kind: "warning", message: skippedCheckWarning(check.task, error) };
        }
        return failed(check, error);
      }
    }),
  );
}

if (require.main === module) {
  process.once("message", async (scan: Scan) => {
    process.send?.(await inspect(scan));
  });
}

function isResult(value: unknown): value is Result {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value.kind === "passed" ||
      ((value.kind === "failed" || value.kind === "warning") &&
        "message" in value &&
        typeof value.message === "string"))
  );
}

// Even a new process can reuse a pre-Cargo scan through nx_files.lock.
// Give the inspector and glob one private workspace context for the group.
// @mara implements ADR-PRIVATE-BUILD-SCAN
// @mara implements REQ-BUILD-INPUT-CHECK
export async function scanBuildInputs(scan: Scan): Promise<Result[]> {
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(tmpdir(), "nx-rust-inputs-"));
    const env = { ...process.env, NX_DAEMON: "false", NX_WORKSPACE_DATA_DIRECTORY: directory };
    return await new Promise<Result[]>((resolve, reject) => {
      const child = fork(__filename, [], { env, execArgv: [] });
      let results: unknown;
      child.once("message", (message) => {
        results = message;
      });
      child.on("error", reject);
      child.once("close", (code, signal) => {
        if (code !== 0) {
          reject(new Error(`input scanner exited with ${signal ?? code}`));
        } else if (
          !Array.isArray(results) ||
          results.length !== scan.tasks.length ||
          !results.every(isResult)
        ) {
          reject(new Error("input scanner returned incomplete results"));
        } else {
          resolve(results);
        }
      });
      try {
        child.send(scan);
      } catch (error) {
        // A graph that cannot be serialized leaves the child waiting for its request.
        child.disconnect();
        reject(error);
      }
    });
  } catch (error) {
    return scan.tasks.map(({ check }) => failed(check, error));
  } finally {
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
