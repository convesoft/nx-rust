import type { ExecutorContext } from "@nx/devkit";
import { spawn } from "node:child_process";
import { forwardSignals } from "../cargo/run-cargo";
import { scanBuildInputs } from "./build-input-scan";
import { type CargoInvocation, cargoEnvironment, printCommand } from "./cargo-invocation";
import { checkDigests, writeDigests } from "./digests";
import type { BuildInputCheck } from "./input-check";
import type { DigestStep } from "./task-guards";

export interface TaskInvocation extends CargoInvocation {
  warnings: string[];
  digests?: DigestStep;
  inputCheck?: BuildInputCheck;
}

// @mara implements REQ-DIAGNOSTICS
export function hakariCheckFailure(task: string, args: readonly string[]): string {
  return `${task}: \`cargo ${args.join(" ")}\` failed, so the hack crate of cargo-hakari is not current, or cargo-hakari could not read the package graph, as its output above says. No task of the workspace's crates that depends on this check runs, so that Nx stores no result for them. Run \`cargo hakari generate\` and \`cargo hakari manage-deps\` in the workspace root and commit the result.`;
}

interface CheckResult {
  failures: string[];
  warnings: string[];
}

/** Check digests and build inputs independently so a task reports both failures. */
// @mara implements REQ-EXTERNAL-DEPS
// @mara implements REQ-BUILD-INPUT-CHECK
export async function checksAfterCargo(
  members: readonly {
    invocation: Pick<TaskInvocation, "digests" | "inputCheck">;
    context: ExecutorContext;
  }[],
): Promise<CheckResult[]> {
  const results = members.map(({ invocation, context }): CheckResult => {
    const step = invocation.digests;
    const failure =
      step === undefined
        ? undefined
        : step.kind === "write"
          ? writeDigests(`${context.projectName ?? ""}:${context.targetName ?? ""}`, step)
          : checkDigests(step);
    return { failures: failure === undefined ? [] : [failure], warnings: [] };
  });
  const checked = members.flatMap(({ invocation, context }, index) => {
    const check = invocation.inputCheck;
    return check === undefined ? [] : [{ check, context, result: results[index] }];
  });
  if (checked.length > 0) {
    const { root, projectGraph, nxJsonConfiguration } = checked[0].context;
    const tasks = checked.map(
      ({ check, context: { projectName, targetName, configurationName } }) => ({
        check,
        projectName,
        targetName,
        configurationName,
      }),
    );
    const inputs = await scanBuildInputs({ root, projectGraph, nxJsonConfiguration, tasks });
    inputs.forEach((input, index) => {
      const { result } = checked[index];
      if (input.kind === "failed") {
        result.failures.push(input.message);
      } else if (input.kind === "warning") {
        result.warnings.push(input.message);
      }
    });
  }
  return results;
}

export async function runCargo(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
  shownFor?: string,
): Promise<boolean> {
  return (await cargoExitCode(invocation, taskEnv, shownFor)) === 0;
}

/** Runs cargo and returns its exit code, or null where it did not start or a signal ended it. */
// Unlike `runCargoForGraph`, leaves `RUSTUP_AUTO_INSTALL` unset so rustup matches plain cargo.
// @mara implements REQ-INFERRED-TARGETS
export async function cargoExitCode(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
  shownFor?: string,
): Promise<number | null> {
  if (shownFor !== undefined) {
    await printCommand(shownFor, invocation);
  }
  return new Promise((resolve) => {
    const child = spawn("cargo", invocation.args, {
      cwd: invocation.cwd,
      env: cargoEnvironment(invocation, taskEnv),
      stdio: "inherit",
    });
    const stopForwarding = forwardSignals(child);
    const finish = (code: number | null) => {
      stopForwarding();
      resolve(code);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === "ENOENT"
          ? `cargo was not found on PATH (${error.message}).`
          : `cargo could not be started: ${error.message}`,
      );
      finish(null);
    });
    child.on("close", finish);
  });
}
