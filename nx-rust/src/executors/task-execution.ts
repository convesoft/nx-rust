import type { ExecutorContext } from "@nx/devkit";
import { spawn } from "node:child_process";
import { scanBuildInputs } from "./build-input-scan";
import { type CargoInvocation, cargoEnvironment, printCommand } from "./cargo-invocation";
import { checkDigests, writeDigests } from "./digests";
import type { BuildInputCheck } from "./input-check";
import type { DigestStep } from "./task-guards";

/** The cargo command of one task and the lines it prints before cargo starts. */
export interface TaskInvocation extends CargoInvocation {
  /** One warning line per option that the task ignores. */
  warnings: string[];
  /**
   * What the task does with the workspace's lockfile once cargo has succeeded: the
   * lockfile task writes the members' digests,
   * and a task whose key holds digests checks them again.
   */
  digests?: DigestStep;
  /**
   * On a crate's `build`: the check of the files that cargo recorded for the
   * crate against the task's inputs, after cargo has succeeded.
   */
  inputCheck?: BuildInputCheck;
}

/**
 * The message of a failed `hakari-check`, after cargo-hakari's own output: which command failed, and
 * that running `cargo hakari generate` and `cargo hakari manage-deps` and
 * committing the result brings the hack crate up to date.
 */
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

/**
 * Runs cargo for a task with the task's environment and the variables of the
 * invocation, which no command of this version has, and with the task's
 * standard streams. Signals that stop the executor reach cargo too.
 *
 * @param taskEnv The task's environment without the variables by which Nx
 *   tells it how it runs and records it (`cargoTaskEnvironment`).
 *
 * Unlike graph creation (`runCargoForGraph`), a task sets no
 * `RUSTUP_AUTO_INSTALL`, so rustup behaves as for plain cargo.
 *
 * @param shownFor In a verbose run, the task whose command it is: the
 *   command's lines ({@link printCommand}), built from the same invocation,
 *   go to standard error before cargo starts. Undefined in every other run, which prints nothing of it.
 * @returns Whether cargo exited with status 0.
 */
// @mara implements REQ-INFERRED-TARGETS
export async function runCargo(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
  shownFor?: string,
): Promise<boolean> {
  if (shownFor !== undefined) {
    // Written out before cargo starts, whose output goes to the same streams.
    await printCommand(shownFor, invocation);
  }
  return new Promise((resolve) => {
    const child = spawn("cargo", invocation.args, {
      cwd: invocation.cwd,
      env: cargoEnvironment(invocation, taskEnv),
      stdio: "inherit",
    });
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const signal of signals) {
      process.on(signal, forward);
    }
    const finish = (success: boolean) => {
      for (const signal of signals) {
        process.off(signal, forward);
      }
      resolve(success);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === "ENOENT"
          ? `cargo was not found on PATH (${error.message}).`
          : `cargo could not be started: ${error.message}`,
      );
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
  });
}
