import type { ExecutorContext, Task, TaskGraph } from "@nx/devkit";
import { batchRunsVerbosely } from "./cargo-invocation";
import type { CargoTargetOptions } from "./command";
import { formGroups, type GroupSelection, planGroups } from "./groups";
import { batchLiveOutput, type GroupMember, type LiveOutput } from "./group-run";
import { filesToKeep, keepFiles, putBack } from "./kept-files";
import { sharedBuildFolders } from "./stage";
import { runTargetGroup } from "./staged-run";
import {
  groupInvocations,
  type PluginExecutor,
  type PreparedTask,
  prepareTask,
  projectWarnings,
  TaskError,
} from "./task";
import { taskEnvironments } from "./task-dotenv";
import { readyUrlProducers, TaskEnvironmentError } from "./task-env";
import { dependencyIds } from "./task-guards";

export interface BatchTaskResult {
  success: boolean;
  status?: "success" | "failure" | "skipped";
  terminalOutput: string;
  startTime: number;
  endTime: number;
}

export interface BatchReport {
  task: string;
  result: BatchTaskResult;
}

interface ReadyTask extends PreparedTask {
  id: string;
  context: ExecutorContext;
  head: string[];
}

function dependenciesOf(graph: TaskGraph, id: string): string[] {
  return dependencyIds(graph.dependencies?.[id]).filter((dep) => dep in graph.tasks);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

// Reports every task in `taskGraph` without throwing (throwing fails the whole batch,
// and omitting a task makes Nx 24 spawn another batch process for it).
// @mara implements REQ-BATCHING
// @mara implements ADR-BATCH-EXECUTOR
export async function* runBatch(
  executor: PluginExecutor,
  taskGraph: TaskGraph,
  inputs: Record<string, CargoTargetOptions>,
  context: ExecutorContext,
): AsyncGenerator<BatchReport> {
  const ids = Object.keys(taskGraph.tasks);
  const reported = new Set<string>();
  const report = (id: string, result: BatchTaskResult): BatchReport => {
    reported.add(id);
    const output = result.terminalOutput;
    return {
      task: id,
      result: {
        ...result,
        status: result.status ?? (result.success ? "success" : "failure"),
        terminalOutput: output === "" || output.endsWith("\n") ? output : `${output}\n`,
      },
    };
  };
  try {
    const started = Date.now();
    // Decided once from the batch process env, never from a crate's `.env`.
    const verbose = batchRunsVerbosely(process.env);
    const live = batchLiveOutput(process.env);
    let environmentOf: ReturnType<typeof taskEnvironments>;
    try {
      environmentOf = taskEnvironments(context);
    } catch (error) {
      if (!(error instanceof TaskEnvironmentError)) throw error;
      for (const id of ids) {
        yield report(id, {
          success: false,
          terminalOutput: environmentFailure(taskGraph.tasks[id], error),
          startTime: started,
          endTime: Date.now(),
        });
      }
      return;
    }

    const ready = new Map<string, ReadyTask>();
    for (const id of ids) {
      const task = taskGraph.tasks[id];
      const start = Date.now();
      let head: string[] = [];
      try {
        const taskContext = contextOf(task, context);
        head = projectWarnings(taskContext, inputs[id]);
        refuseReadyUrl(task, context);
        const environment = environmentOf(task);
        if ("failure" in environment) throw new TaskError(environment.failure);
        const prepared = prepareTask(executor, inputs[id] ?? {}, taskContext, environment.env);
        // Check the full graph because Nx removes restored intermediates from the batch graph.
        const graph = context.taskGraph ?? taskGraph;
        if (
          task.cache &&
          environment.env.NX_SKIP_NX_CACHE !== "true" &&
          dependenciesOf(graph, id).some((dependency) => {
            const producer = graph.tasks[dependency];
            return (
              producer.parallelism !== false &&
              contextOf(producer, context).target?.executor === executor.name
            );
          })
        ) {
          throw new TaskError(
            `${taskLabel(task)}: Nx can recompute this task's cache key after the batch without checking its runtime inputs. Run with --batch=false.`,
          );
        }
        ready.set(id, {
          ...prepared,
          id,
          context: taskContext,
          head: [
            ...head,
            ...prepared.warnings,
            ...(prepared.testMode?.note === undefined ? [] : [prepared.testMode.note]),
          ],
        });
      } catch (error) {
        const message =
          error instanceof TaskEnvironmentError
            ? environmentFailure(task, error)
            : error instanceof TaskError
              ? error.message
              : [
                  `${taskLabel(task)}: @convesoft/nx-rust could not prepare this task in its batch. The task does not run, so that Nx stores no result for it.`,
                  errorDetail(error),
                ].join("\n");
        yield report(id, {
          success: false,
          terminalOutput: [...head, message].join("\n"),
          startTime: start,
          endTime: Date.now(),
        });
      }
    }

    const refused = sharedBuildFolders(
      [...ready.values()].filter((task) => task.target === "build").map((task) => task.id),
      context,
    );
    for (const [id, problem] of refused) {
      const task = ready.get(id);
      ready.delete(id);
      const now = Date.now();
      yield report(id, {
        success: false,
        terminalOutput: [...(task?.head ?? []), problem].join("\n"),
        startTime: now,
        endTime: now,
      });
    }

    const done = new Map<string, boolean>(
      ids.filter((id) => !ready.has(id)).map((id) => [id, false]),
    );
    while (done.size < ids.length) {
      const wave: ReadyTask[] = [];
      for (const [id, task] of ready) {
        if (done.has(id)) continue;
        const deps = dependenciesOf(taskGraph, id);
        const failed = deps.filter((dependency) => done.get(dependency) === false);
        if (failed.length > 0) {
          done.set(id, false);
          const now = Date.now();
          yield report(id, {
            success: false,
            status: "skipped",
            terminalOutput: `${task.task}: not run, because ${failed.join(" and ")}, on which it depends, failed.`,
            startTime: now,
            endTime: now,
          });
          continue;
        }
        if (deps.every((dependency) => done.get(dependency) === true)) {
          wave.push(task);
        }
      }
      if (wave.length === 0 && done.size >= ids.length) break;
      if (wave.length === 0) {
        for (const id of ids.filter((id) => !done.has(id))) {
          done.set(id, false);
          const now = Date.now();
          yield report(id, {
            success: false,
            terminalOutput: `${taskLabel(taskGraph.tasks[id])}: @convesoft/nx-rust found no order in which the tasks of this batch can run. The task does not run, so that Nx stores no result for it.`,
            startTime: now,
            endTime: now,
          });
        }
        break;
      }
      for (const group of wholeWorkspaceFirst(planGroups(formGroups(wave)))) {
        for (const entry of await runReadyGroup(
          group.tasks,
          group.selection,
          context.root,
          verbose,
          live,
        )) {
          done.set(entry.task, entry.result.success);
          yield report(entry.task, entry.result);
        }
      }
    }
    const ended = Date.now();
    for (const [id, problem] of unreportedProblems(ids, reported)) {
      yield report(id, {
        success: false,
        terminalOutput: `${taskLabel(taskGraph.tasks[id])}: @convesoft/nx-rust ${problem} The task fails without running, so that Nx stores no successful result for it. Run the tasks with --batch=false, and report this as a bug of @convesoft/nx-rust.`,
        startTime: ended,
        endTime: ended,
      });
    }
  } catch (error) {
    const message = errorDetail(error);
    const now = Date.now();
    for (const id of ids.filter((id) => !reported.has(id))) {
      yield report(id, {
        success: false,
        terminalOutput: `${taskLabel(taskGraph.tasks[id])}: @convesoft/nx-rust could not run this task in its batch. The task does not run, so that Nx stores no result for it.\n${message}`,
        startTime: now,
        endTime: now,
      });
    }
  }
}

async function runReadyGroup(
  group: readonly ReadyTask[],
  selection: GroupSelection,
  root: string,
  verbose: boolean,
  live: LiveOutput,
): Promise<BatchReport[]> {
  const start = Date.now();
  const head = (task: ReadyTask): string[] =>
    selection.kind === "alone" && selection.note !== undefined
      ? [...task.head, selection.note]
      : task.head;
  try {
    const invocations = groupInvocations(group, root, selection);
    const members: { task: ReadyTask; member: GroupMember }[] = [];
    const reports: BatchReport[] = [];
    group.forEach((task, index) => {
      const invocation = invocations[index];
      if (typeof invocation === "string") {
        reports.push({
          task: task.id,
          result: {
            success: false,
            status: "failure",
            terminalOutput: [...head(task), invocation].join("\n"),
            startTime: start,
            endTime: Date.now(),
          },
        });
      } else {
        members.push({ task, member: { prepared: task, invocation, context: task.context } });
      }
    });
    const candidates = filesToKeep(
      members.map(({ member }) => member),
      members.map(({ task }) => task.id),
      selection,
      group[0].context,
    );
    const keeping =
      "problem" in candidates ? candidates : keepFiles(candidates.files, candidates.directories);
    if ("problem" in keeping) {
      const end = Date.now();
      for (const { task } of members) {
        reports.push({
          task: task.id,
          result: {
            success: false,
            status: "failure",
            terminalOutput: [...head(task), keptFileMessage(task.task, [keeping.problem])].join(
              "\n",
            ),
            startTime: start,
            endTime: end,
          },
        });
      }
      return reports;
    }
    let results: Awaited<ReturnType<typeof runTargetGroup>>;
    let restored: ReturnType<typeof putBack>;
    try {
      results = await runTargetGroup(
        members.map(({ member }) => member),
        selection,
        verbose,
        live,
      );
    } finally {
      restored = putBack(keeping.keeping);
    }
    const end = Date.now();
    const { problems, warning } = restored;
    const failed = problems.length > 0;
    members.forEach(({ task }, index) => {
      const { success, output } = results[index];
      reports.push({
        task: task.id,
        result: {
          success: success && !failed,
          status: success && !failed ? "success" : "failure",
          terminalOutput: [
            ...head(task),
            ...(output === "" ? [] : [output]),
            ...(failed ? [keptFileMessage(task.task, problems)] : []),
            ...(warning === undefined ? [] : [`${task.task}: warning: ${warning}.`]),
          ].join("\n"),
          startTime: start,
          endTime: end,
        },
      });
    });
    return reports;
  } catch (error) {
    const message = errorDetail(error);
    const end = Date.now();
    return group.map((task) => ({
      task: task.id,
      result: {
        success: false,
        status: "failure",
        terminalOutput: [
          ...head(task),
          `${task.task}: @convesoft/nx-rust could not run the cargo command of this task's group. The task does not run, so that Nx stores no result for it.`,
          message,
        ].join("\n"),
        startTime: start,
        endTime: end,
      },
    }));
  }
}

// @mara implements REQ-DIAGNOSTICS
function keptFileMessage(task: string, problems: readonly string[]): string {
  return `${task}: @convesoft/nx-rust ${problems.join("; ")}. The cargo commands of this task's group link again the files that builds of this command store, and the plugin keeps those files in a stage of the artifact directory and puts them back when the group ends, so that tasks that depend on the builds read what Nx stored for them; where it cannot, the tasks of the group fail. Check that the artifact directory can be written to and has space, and run the command again.`;
}

// Fails batch tasks waiting for `readyWhen: { signal: true }` because Nx only passes `NX_READY_URL` to solo tasks.
function refuseReadyUrl(task: Task, context: ExecutorContext): void {
  const producers =
    context.taskGraph === undefined || context.projectGraph === undefined
      ? []
      : readyUrlProducers(task.id, context.taskGraph, context.projectGraph);
  if (producers.length === 0) return;
  const named = producers.join(" and ");
  throw new TaskError(
    `${taskLabel(task)}: this task waits for ${named} to be ready, and ${producers.length === 1 ? "that continuous task reports" : "those continuous tasks report"} ready by signal (readyWhen: { "signal": true }), so Nx gives the task NX_READY_URL when it runs on its own, which a batch cannot give it. The task does not run in this batch, so that Nx stores no result for it under an environment that differs from the one a run on its own has. Run the command with --batch=false, or, to run every task of the repository on its own, set NX_BATCH_MODE=false in the root .env; that turns batching off for every task, of @convesoft/nx-rust and of every other plugin.`,
  );
}

// Run whole-workspace groups before solo groups so solo crates overwrite their own outputs last.
function wholeWorkspaceFirst<T extends { selection: GroupSelection }>(groups: readonly T[]): T[] {
  return [
    ...groups.filter((group) => group.selection.kind === "workspace"),
    ...groups.filter((group) => group.selection.kind !== "workspace"),
  ];
}

export function unreportedProblems(
  ids: readonly string[],
  reported: ReadonlySet<string>,
): Map<string, string> {
  return new Map(
    ids
      .filter((id) => !reported.has(id))
      .map((id) => [id, "ended this batch without a result for this task."]),
  );
}

export function contextOf(task: Task, context: ExecutorContext): ExecutorContext {
  const { project, target, configuration } = task.target;
  return {
    ...context,
    projectName: project,
    targetName: target,
    ...(configuration === undefined ? {} : { configurationName: configuration }),
    target: context.projectsConfigurations?.projects?.[project]?.targets?.[target],
  };
}

function environmentFailure(task: Task, error: TaskEnvironmentError): string {
  return `${taskLabel(task)}: @convesoft/nx-rust cannot rebuild this task's environment in a batch, because ${error.message}. The task does not run, so that Nx stores no result for it. Run the tasks with --batch=false, or use an Nx version that @convesoft/nx-rust supports.`;
}

function taskLabel(task: Task | undefined): string {
  return task === undefined ? "?" : `${task.target.project}:${task.target.target}`;
}
