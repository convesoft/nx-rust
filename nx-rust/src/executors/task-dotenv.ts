import type { ExecutorContext, Task } from "@nx/devkit";
import { loadTaskEnv } from "../compatibility/nx-bridge";
import { dotenvProblem, nxDependency, readTaskDotenv, type TaskDotenv } from "./dotenv-check";
import {
  batchTaskEnvironment,
  cargoTaskEnvironment,
  type EnvVariablesForTask,
  runDependentVariables,
  shieldValue,
  TaskEnvironmentError,
  taskLayerVariables,
  withNxBridge,
} from "./task-env";
import { graphTaskOf, singleTaskShape, TaskError } from "./task-guards";

export type TaskEnvironment = { env: NodeJS.ProcessEnv; dotenv: TaskDotenv } | { failure: string };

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

export function taskEnvironments(context: ExecutorContext): (task: Task) => TaskEnvironment {
  if (context.projectGraph === undefined) {
    throw new TaskEnvironmentError("Nx gave the batch no project graph");
  }
  // Check the batch API first so diagnostics name the first missing export.
  const { getEnvVariablesForTask } = withNxBridge(() =>
    loadTaskEnv(context.root, ["getEnvVariablesForTask", "getEnvFilesForTask"]),
  );
  return (task) => prepareEnvironment(context, task, getEnvVariablesForTask);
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

// Rebuilds a batch task's dotenv layer on copies without calling `dotenv.config`,
// which would reopen checked files and can mutate `process.env` with vault values (nxr-gcknzm).
export function taskDotenvLayer(
  dotenv: TaskDotenv,
  processEnv: NodeJS.ProcessEnv,
  mode: "batch" | "single",
): { env: NodeJS.ProcessEnv } | { failure: string } {
  const load = processEnv.NX_LOAD_DOT_ENV_FILES === "true";
  const env = { ...processEnv };
  if (mode === "batch" || !load) {
    // Unload each root file individually as Nx does; preserve task-layer vars on single tasks.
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
  if (failure !== undefined) return { failure };
  if (mode === "single") return { env };
  for (const name of Object.keys(dotenv.raw)) {
    if (Object.prototype.hasOwnProperty.call(runDependentVariables, name)) {
      env[name] = shieldValue;
    }
  }
  if (!load || dotenv.origin.size === 0) return { env };
  const expanded = expand(dotenv.nxFile, dotenv.raw, env);
  // Single tasks see unescaped dollars after parent expansion; re-check expanded values here too.
  const problem = dotenvProblem(dotenv, expanded);
  return problem === undefined ? { env: expanded } : { failure: problem };
}

// Pass copies because dotenv-expand mutates both inputs; publish checks need raw definitions.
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
