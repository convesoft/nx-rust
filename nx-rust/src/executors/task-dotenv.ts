import type { ExecutorContext, Task } from "@nx/devkit";
import { loadTaskEnv, NxBridgeError } from "../compatibility/nx-bridge";
import { dotenvProblem, nxDependency, readTaskDotenv, type TaskDotenv } from "./dotenv-check";
import {
  batchTaskEnvironment,
  cargoTaskEnvironment,
  type EnvVariablesForTask,
  runDependentVariables,
  shieldValue,
  TaskEnvironmentError,
  taskLayerVariables,
  toTaskEnvironmentError,
} from "./task-env";
import { graphTaskOf, singleTaskShape, TaskError } from "./task-guards";

export type TaskEnvironment = { env: NodeJS.ProcessEnv; dotenv: TaskDotenv } | { failure: string };

/** Keep the graph's id and configuration when Nx supplies a task graph. */
export function singleTask(context: ExecutorContext): Task {
  const project = context.projectName ?? "";
  const target = context.targetName ?? "";
  const configuration = context.configurationName;
  return (
    graphTaskOf(context) ?? {
      id: `${project}:${target}`,
      target: { project, target, ...(configuration === undefined ? {} : { configuration }) },
      overrides: {},
      outputs: [],
      cache: false,
      parallelism: true,
    }
  );
}

export function singleCargoEnvironment(context: ExecutorContext): NodeJS.ProcessEnv {
  const task = singleTask(context);
  try {
    const result = prepareEnvironment(context, task);
    if ("failure" in result) {
      throw new TaskError(result.failure);
    }
    return result.env;
  } catch (error) {
    if (!(error instanceof TaskEnvironmentError)) {
      throw error;
    }
    throw new TaskError(
      `${task.target.project}:${task.target.target}: @convesoft/nx-rust cannot check the dotenv files of this task, because ${error.message}. The task does not run, so that Nx stores no result for it. Use an Nx version that @convesoft/nx-rust supports.`,
    );
  }
}

/** Resolve the batch's Nx API before preparing any one task. */
export function taskEnvironments(context: ExecutorContext): (task: Task) => TaskEnvironment {
  if (context.projectGraph === undefined) {
    throw new TaskEnvironmentError("Nx gave the batch no project graph");
  }
  try {
    // The diagnostic names the first missing export. Check the batch API first.
    const { getEnvVariablesForTask } = loadTaskEnv(context.root, [
      "getEnvVariablesForTask",
      "getEnvFilesForTask",
    ]);
    return (task) => prepareEnvironment(context, task, getEnvVariablesForTask);
  } catch (error) {
    if (error instanceof NxBridgeError) {
      throw toTaskEnvironmentError(error);
    }
    throw error;
  }
}

// @mara implements REQ-BATCHING
// @mara implements REQ-RELEASE
export function prepareEnvironment(
  context: ExecutorContext,
  task: Task,
  batch?: EnvVariablesForTask,
): TaskEnvironment {
  if (context.projectGraph === undefined) {
    throw new TaskEnvironmentError("Nx gave the task no project graph");
  }
  const { project, target } = task.target;
  const projectRoot = task.projectRoot ?? context.projectsConfigurations?.projects?.[project]?.root;
  const shaped = { ...task, projectRoot };
  const dotenv = readTaskDotenv(shaped, context.projectGraph, context.root);
  const layer = taskDotenvLayer(dotenv, process.env, batch ? "batch" : "single");
  if ("failure" in layer) {
    return { failure: `${project}:${target}: ${layer.failure}` };
  }
  const env = batch
    ? batchTaskEnvironment(layer.env, shaped, batch, process.env)
    : cargoTaskEnvironment(layer.env, singleTaskShape(context));
  return { env, dotenv };
}

/**
 * Nx already expanded a single task's files in the parent. A batch has
 * only the command environment. Check the original values before shielding
 * Nx's own variables or expanding any task definitions in the fork.
 *
 * Work on copies throughout. Nx's getEnvFilesForTask supplies file order,
 * then batchTaskEnvironment applies Nx's task variables after this layer.
 * The result must match a single task without changing the batch process.
 * Calling dotenv.config again would reopen the checked files and can write
 * vault variables to process.env even with a separate processEnv (nxr-gcknzm).
 */
export function taskDotenvLayer(
  dotenv: TaskDotenv,
  processEnv: NodeJS.ProcessEnv,
  mode: "batch" | "single",
): { env: NodeJS.ProcessEnv } | { failure: string } {
  const load = processEnv.NX_LOAD_DOT_ENV_FILES === "true";
  const env = { ...processEnv };
  if (mode === "batch" || !load) {
    // Nx unloads each root file in isolation. Its values must not count as
    // command overrides during validation. A pseudo-terminal can restore
    // them on a single task, where Nx's later task variables must survive.
    for (const root of dotenv.roots) {
      const values = expand(dotenv.nxFile, root, {});
      for (const [name, value] of Object.entries(values)) {
        if (env[name] === value && (mode === "batch" || !taskLayerVariables.includes(name))) {
          delete env[name];
        }
      }
    }
  }
  const failure = dotenvProblem(dotenv, env);
  if (failure !== undefined) {
    return { failure };
  }
  if (mode === "single") {
    return { env };
  }
  for (const name of Object.keys(dotenv.raw)) {
    if (Object.prototype.hasOwnProperty.call(runDependentVariables, name)) {
      env[name] = shieldValue;
    }
  }
  if (!load || dotenv.origin.size === 0) {
    return { env };
  }
  const expanded = expand(dotenv.nxFile, dotenv.raw, env);
  // A single task sees escaped dollars after Nx removes the backslashes.
  // Keep the same check on those values without reopening the files.
  const problem = dotenvProblem(dotenv, expanded);
  return problem === undefined ? { env: expanded } : { failure: problem };
}

// Nx's dotenv.config populates missing names before dotenv-expand runs.
// Both inputs are copies because expand writes to both, and publish checks
// need the original definitions and their file names.
function expand(
  nxFile: string,
  raw: Record<string, string>,
  ambient: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const { expand } = nxDependency(nxFile, "dotenv-expand");
  if (typeof expand !== "function") {
    throw new TaskEnvironmentError("the dotenv-expand package of the installed Nx lacks expand");
  }
  const processEnv = { ...raw, ...ambient };
  expand({ parsed: { ...raw }, processEnv });
  return processEnv;
}
