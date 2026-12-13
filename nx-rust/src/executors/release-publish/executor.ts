import type { ExecutorContext, TaskGraph } from "@nx/devkit";
import { type PublishInput, type PublishReport, publishTasks } from "../../release/publish";
import { batchRunsVerbosely, printCommand, taskRunsVerbosely } from "../cargo-invocation";
import { prepareEnvironment, singleTask, taskEnvironments } from "../task-dotenv";
import { TaskEnvironmentError } from "../task-env";

/**
 * The executor of `nx-release-publish`, `@convesoft/nx-rust:release-publish`,
 * for a task that Nx runs on its own, as with `NX_BATCH_MODE=false`: the task
 * runs the same checks as in a batch and one `cargo publish --locked -p
 * <crate>` for its own crate, with its target registry, after the dotenv check of the cargo executors.
 */
// @mara implements REQ-RELEASE
export default async function releasePublish(
  options: Record<string, unknown>,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  const task = singleTask(context);
  let environment: PublishInput["environment"];
  try {
    environment = prepareEnvironment(context, task);
  } catch (error) {
    if (!(error instanceof TaskEnvironmentError)) {
      throw error;
    }
    environment = {
      failure: `${task.target.project}:${task.target.target}: @convesoft/nx-rust cannot check the dotenv files of this task, because ${error.message}. Nothing was published. Use an Nx version that @convesoft/nx-rust supports.`,
    };
  }
  let success = false;
  for await (const report of publishTasks([{ id: task.id, task, options, environment }], {
    context,
    ...(taskRunsVerbosely(context) ? { announce: printCommand } : {}),
  })) {
    success = report.result.success;
    const stream = success ? process.stdout : process.stderr;
    await new Promise<void>((resolve) =>
      stream.write(report.result.terminalOutput, () => resolve()),
    );
  }
  return { success };
}

/**
 * The batch implementation of `@convesoft/nx-rust:release-publish`, which
 * receives the runnable `nx-release-publish` tasks of one release group and publishes the
 * crates of each Cargo
 * workspace and registry with one `cargo publish` (`ADR-BATCHED-PUBLISH`). Each task gets
 * the environment that it gets when
 * it runs on its own, checked as there, and a result of its own, also where its environment cannot
 * be rebuilt.
 */
// @mara implements REQ-BATCHING
export async function* batch(
  taskGraph: TaskGraph,
  inputs: Record<string, Record<string, unknown>>,
  _overrides: unknown,
  context: ExecutorContext,
): AsyncGenerator<PublishReport> {
  const ids = Object.keys(taskGraph.tasks);
  let environmentOf: ReturnType<typeof taskEnvironments> | { failure: string };
  try {
    environmentOf = taskEnvironments(context);
  } catch (error) {
    environmentOf = { failure: reason(error) };
  }
  const publishInputs: PublishInput[] = ids.map((id) => {
    const task = taskGraph.tasks[id];
    const label = `${task.target.project}:${task.target.target}`;
    const failed = (message: string) => ({
      failure: `${label}: @convesoft/nx-rust cannot rebuild this task's environment in a batch, because ${message}. Nothing was published. Run the tasks with NX_BATCH_MODE=false, or use an Nx version that @convesoft/nx-rust supports.`,
    });
    let environment: PublishInput["environment"];
    try {
      environment =
        "failure" in environmentOf ? failed(environmentOf.failure) : environmentOf(task);
    } catch (error) {
      environment = failed(reason(error));
    }
    return { id, task, options: inputs[id] ?? {}, environment };
  });
  // Decided once for the batch, from the batch process's own environment.
  const verbose = batchRunsVerbosely(process.env);
  yield* publishTasks(publishInputs, { context, ...(verbose ? { announce: printCommand } : {}) });
}

// Why the environment cannot be rebuilt: the reason of the plugin's own
// error, or the whole error of an unexpected one.
function reason(error: unknown): string {
  if (error instanceof TaskEnvironmentError) {
    return error.message;
  }
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
