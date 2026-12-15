import type { ExecutorContext } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { compareText, isRecord } from "../common";
import { commandIdVariable } from "../graph/lockfile-task";
import {
  failedInputLine,
  inputAssignment,
  inputErrorsVariable,
  inputRecordRoot,
  recordedProbe,
} from "../graph/script-input";

// All configurations of the same target share its runtime commands; require one completion
// per configuration so a sibling cannot mask a killed shell.
// @mara implements REQ-TOOLCHAIN-KEY
export function incompleteProbe(context: ExecutorContext, commandId: string): boolean {
  const configurations = Object.values(context.taskGraph?.tasks ?? {}).filter(
    ({ target }) => target.project === context.projectName && target.target === context.targetName,
  ).length;
  return (context.target?.inputs ?? []).some((input) => {
    if (typeof input === "string" || !("runtime" in input)) return false;
    const probe = recordedProbe(input.runtime);
    // A cached graph from another plugin version may carry a probe whose record we cannot interpret.
    if (!probe) return input.runtime.startsWith(inputAssignment);
    if (!commandId) return true;
    const record = join(context.root, inputRecordRoot, commandId, probe.key);
    return (statSync(record, { throwIfNoEntry: false })?.size ?? 0) < Math.max(1, configurations);
  });
}

// Memoized per process so batched tasks sharing command+env run each probe once.
const outcomes = new Map<string, string | undefined>();

// Re-runs plugin runtime input scripts with stderr enabled to warn when a failing probe
// would make Nx hash a non-repeating failure line.
// @mara implements REQ-INPUT-FILES
export function failedInputWarnings(
  task: string,
  inputs: readonly unknown[] | undefined,
  root: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const commands = (inputs ?? []).flatMap((input) =>
    isRecord(input) && typeof input.runtime === "string" && input.runtime.includes(failedInputLine)
      ? [recordedProbe(input.runtime)?.command ?? input.runtime]
      : [],
  );
  const warnings: string[] = [];
  for (const command of new Set(commands)) {
    const error = failure(command, root, env);
    if (error !== undefined) {
      warnings.push(
        [
          `${task}: a runtime input that @convesoft/nx-rust gives this task failed when the executor ran it for this task, in the repository root with the task's environment. The command`,
          `  ${command}`,
          error === ""
            ? "printed the line that says so, and its script wrote nothing to standard error."
            : `printed the line that says so, and its script wrote to standard error:\n${error}`,
          "If it failed the same way when Nx computed the task's cache key, that key repeats in no other run, and Nx does not restore this result from its cache.",
        ].join("\n"),
      );
    }
  }
  return warnings;
}

function failure(command: string, root: string, env: NodeJS.ProcessEnv): string | undefined {
  // Drop commandIdVariable so re-running the probe adds nothing to this command's record.
  const runEnv: NodeJS.ProcessEnv = { ...env, [inputErrorsVariable]: "2" };
  delete runEnv[commandIdVariable];
  const key = JSON.stringify([
    command,
    root,
    Object.entries(runEnv).sort(([a], [b]) => compareText(a, b)),
  ]);
  if (outcomes.has(key)) return outcomes.get(key);
  const run = spawnSync("sh", ["-c", command], {
    cwd: root,
    env: runEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const outcome =
    run.error === undefined && run.stdout.split("\n").includes(failedInputLine)
      ? run.stderr.trim()
      : undefined;
  outcomes.set(key, outcome);
  return outcome;
}
