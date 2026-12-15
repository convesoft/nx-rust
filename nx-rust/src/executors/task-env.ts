import type { ProjectGraph, Task } from "@nx/devkit";
import { isRecord } from "../common";
import { loadCreateTaskGraph, NxBridgeError, type NxTaskEnv } from "../compatibility/nx-bridge";

export class TaskEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskEnvironmentError";
  }
}

export function toTaskEnvironmentError(error: NxBridgeError): TaskEnvironmentError {
  const { failure } = error;
  return new TaskEnvironmentError(
    failure.kind === "load"
      ? `${failure.module} cannot be loaded from the installed Nx (${failure.reason})`
      : `the installed Nx lacks ${failure.exportName} in ${failure.module}`,
  );
}

export function withNxBridge<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof NxBridgeError) {
      throw toTaskEnvironmentError(error);
    }
    throw error;
  }
}

// Nx 24 per-invocation/terminal/UI variables omitted from cargo's env so results
// do not depend on whether a task runs alone, in a batch, or in a pseudo-terminal.
export const nxRunVariables = [
  "NX_TASK_HASH",
  "NX_TERMINAL_OUTPUT_PATH",
  "NX_TERMINAL_CAPTURE_STDERR",
  "NX_STREAM_OUTPUT",
  "NX_PREFIX_OUTPUT",
  "FORCE_COLOR",
  "NX_PSEUDO_TERMINAL_EXEC_ARGV",
  "NX_PSEUDO_IPC_PATH",
  "NX_PSEUDO_IPC_FORK_ID",
  "NX_TUI_AUTO_EXIT",
  "NX_VERBOSE_LOGGING",
  "NX_ANALYTICS_SESSION_ID",
  "NX_SET_CLI",
  "NX_ORIGINAL_FORCE_COLOR",
  "NX_READY_SIGNAL_SOCKET",
  "NX_READY_SIGNAL_TASK",
] as const;

// Project-identifying variables stripped so batched crates share one environment (ADR-TASK-NAME-VARIABLES).
export const taskNameVariables = ["NX_TASK_TARGET_PROJECT", "LERNA_PACKAGE_NAME"] as const;

// Set by Nx after a single task's dotenv/task layers; re-applied in the same order for batch tasks.
export const afterTaskLayer: Readonly<Record<string, string>> = {
  NX_FORKED_TASK_EXECUTOR: "true",
  NX_CLI_SET: "true",
};

export interface TaskShape {
  configuration: string | undefined;
  readyUrlDependency: boolean;
}

interface ReadinessTaskGraph {
  tasks: Record<string, { continuous?: boolean; target: { project: string; target: string } }>;
  continuousDependencies?: Record<string, unknown[]>;
}

interface ReadinessProjectGraph {
  nodes: Record<string, { data?: { targets?: Record<string, { readyWhen?: unknown }> } }>;
}

// Continuous tasks with `waitFor: "ready"` and `readyWhen: { signal }` are the only
// Nx 24 readiness checks that inject `NX_READY_URL` into a single task's environment.
// @mara implements REQ-BATCHING
export function readyUrlProducers(
  taskId: string,
  taskGraph: ReadinessTaskGraph,
  projectGraph: ReadinessProjectGraph,
): string[] {
  const edges: unknown[] = taskGraph.continuousDependencies?.[taskId] ?? [];
  return edges.flatMap((edge) => {
    if (!isRecord(edge) || typeof edge.id !== "string" || edge.waitFor !== "ready") {
      return [];
    }
    const producer = taskGraph.tasks[edge.id];
    if (producer === undefined || producer.continuous === false) {
      return [];
    }
    const readyWhen =
      projectGraph.nodes[producer.target.project]?.data?.targets?.[producer.target.target]
        ?.readyWhen;
    return isRecord(readyWhen) && readyWhen.signal != null ? [edge.id] : [];
  });
}

// Variables whose value during dotenv expansion depends on how Nx runs the task.
export const runDependentVariables: Readonly<Record<string, string>> = {
  FORCE_COLOR:
    "Nx sets it for a batch and for a task whose output it pipes, and removes it from a task whose output it writes to a file",
  NX_ORIGINAL_FORCE_COLOR:
    "Nx sets it in its own process where the command has FORCE_COLOR=0, and removes it from batches and tasks",
  NX_WORKSPACE_ROOT: "Nx sets it for a batch, and for a task only after its dotenv files",
  NX_SKIP_NX_CACHE: "Nx sets it for a batch, and for a task only after its dotenv files",
  NX_INVOCATION_ANCESTOR_PIDS:
    "Nx adds its own process to it for a batch, and for a task only after its dotenv files",
  NX_READY_URL:
    "Nx sets it for a task that waits for a continuous task that reports ready by signal, and removes it from batches",
  NX_READY_SIGNAL_SOCKET:
    "Nx sets it for a task with continuous dependencies and removes it from batches",
  NX_READY_SIGNAL_TASK:
    "Nx sets it for a task with continuous dependencies and removes it from batches",
  NX_FORKED_TASK_EXECUTOR:
    "Nx sets it in the process of a batch and of a task, but not in its own, where it expands the dotenv files of a task run on its own",
  NX_TUI: "Nx sets it from the output style and the terminal UI, and to false for every task",
  NX_TUI_AUTO_EXIT: "Nx sets it from the command's --tui-auto-exit",
  NX_STREAM_OUTPUT: "Nx sets it from the output style, the terminal UI and --batch",
  NX_PREFIX_OUTPUT: "Nx sets it from the output style and --batch",
  NX_VERBOSE_LOGGING: "Nx sets it from the command's --verbose",
  NX_ANALYTICS_SESSION_ID: "Nx sets it for each command where its analytics are on",
  NX_TASK_HASH: "Nx sets it for each task only after its dotenv files",
  NX_TERMINAL_OUTPUT_PATH: "Nx sets it, by output style, for each task only after its dotenv files",
  NX_TERMINAL_CAPTURE_STDERR:
    "Nx sets it, by output style, for each task only after its dotenv files",
  NX_TASK_TARGET_PROJECT: "Nx sets it for each task only after its dotenv files",
  NX_TASK_TARGET_TARGET: "Nx sets it for each task only after its dotenv files",
  NX_TASK_TARGET_CONFIGURATION: "Nx sets it for each task only after its dotenv files",
  LERNA_PACKAGE_NAME: "Nx sets it for each task only after its dotenv files",
  NX_SET_CLI: "Nx removes it from each task only after its dotenv files",
  NX_PSEUDO_TERMINAL_EXEC_ARGV:
    "Nx's pseudo-terminal sets it for a task that runs in a terminal, alone, after its dotenv files",
  NX_PSEUDO_IPC_PATH:
    "Nx's pseudo-terminal sets it for a task that runs in a terminal, alone, after its dotenv files",
  NX_PSEUDO_IPC_FORK_ID:
    "Nx's pseudo-terminal sets it for a task that runs in a terminal, alone, after its dotenv files",
};

// Strips run/project variables and normalizes keys that Nx's pseudo-terminal
// can restore from the parent `nx` process (`NX_SKIP_NX_CACHE`, `NX_TASK_TARGET_CONFIGURATION`, `NX_READY_URL`).
// @mara implements ADR-TASK-NAME-VARIABLES
export function cargoTaskEnvironment(env: NodeJS.ProcessEnv, task: TaskShape): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of [...nxRunVariables, ...taskNameVariables]) {
    delete copy[name];
  }
  if (copy.NX_SKIP_NX_CACHE !== "true") {
    delete copy.NX_SKIP_NX_CACHE;
  }
  if (task.configuration === undefined) {
    delete copy.NX_TASK_TARGET_CONFIGURATION;
  } else {
    copy.NX_TASK_TARGET_CONFIGURATION = task.configuration;
  }
  if (!task.readyUrlDependency) {
    delete copy.NX_READY_URL;
  }
  return copy;
}

// Variables Nx sets or removes for a task after its dotenv layer.
export const taskLayerVariables = [
  "FORCE_COLOR",
  "NX_WORKSPACE_ROOT",
  "NX_SKIP_NX_CACHE",
  "NX_INVOCATION_ANCESTOR_PIDS",
  "NX_TERMINAL_OUTPUT_PATH",
  "NX_TERMINAL_CAPTURE_STDERR",
  "NX_STREAM_OUTPUT",
  "NX_PREFIX_OUTPUT",
  "NX_TASK_TARGET_PROJECT",
  "NX_TASK_TARGET_TARGET",
  "NX_TASK_TARGET_CONFIGURATION",
  "NX_TASK_HASH",
  "LERNA_PACKAGE_NAME",
  "NX_TUI",
  "NX_SET_CLI",
  "NX_ORIGINAL_FORCE_COLOR",
  "NX_READY_SIGNAL_SOCKET",
  "NX_READY_SIGNAL_TASK",
  "NX_READY_URL",
  ...Object.keys(afterTaskLayer),
];

// Root dotenv files unloaded individually by Nx's `unloadDotEnvFiles`.
export const rootDotenvFiles = [".env", ".local.env", ".env.local"] as const;

export type EnvVariablesForTask = NxTaskEnv["getEnvVariablesForTask"];

// Applies Nx's per-task layer over a batch task's dotenv layer while keeping the
// batch's `NX_INVOCATION_ANCESTOR_PIDS` (otherwise it would include the batch worker).
export function batchTaskEnvironment(
  base: NodeJS.ProcessEnv,
  task: Task,
  taskLayer: EnvVariablesForTask,
  processEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = environment(
    taskLayer(
      task,
      { ...base },
      base.FORCE_COLOR,
      processEnv.NX_SKIP_NX_CACHE === "true",
      false,
      null,
      null,
    ),
    "getEnvVariablesForTask",
    task,
  );
  if (processEnv.NX_INVOCATION_ANCESTOR_PIDS === undefined) {
    delete env.NX_INVOCATION_ANCESTOR_PIDS;
  } else {
    env.NX_INVOCATION_ANCESTOR_PIDS = processEnv.NX_INVOCATION_ANCESTOR_PIDS;
  }
  Object.assign(env, afterTaskLayer);
  return cargoTaskEnvironment(definedOnly(env), {
    configuration: task.target.configuration,
    readyUrlDependency: false,
  });
}

// Placeholder assigned to run-dependent variables before batch dotenv-expand so
// recursive definitions cannot exhaust memory; never reaches cargo.
export const shieldValue = "\u0001@convesoft/nx-rust";

function definedOnly(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

function environment(value: unknown, part: string, task: Task): NodeJS.ProcessEnv {
  if (
    !isRecord(value) ||
    !Object.values(value).every((entry) => entry === undefined || typeof entry === "string")
  ) {
    throw new TaskEnvironmentError(
      `${part} of the installed Nx gives no environment for ${task.id}`,
    );
  }
  return { ...(value as NodeJS.ProcessEnv) };
}

// @mara implements REQ-RELEASE
export function nxTaskConfiguration(
  root: string,
  graph: ProjectGraph,
  project: string,
  target: string,
  configuration: string | undefined,
): string | undefined {
  const { resolveConfiguration } = withNxBridge(() => loadCreateTaskGraph(root));
  const node = graph.nodes[project];
  if (node === undefined) {
    throw new TaskEnvironmentError(`the project graph has no project ${project}`);
  }
  const resolved: unknown = resolveConfiguration.call(
    { projectGraph: graph },
    node,
    target,
    configuration,
  );
  return typeof resolved === "string" && resolved !== "" ? resolved : undefined;
}
