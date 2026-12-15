import type { ExecutorContext } from "@nx/devkit";
import { join } from "node:path";
import { pushMap } from "../common";
import { checkTaskCargo, UnsupportedCargoError } from "../compatibility/cargo-version";
import { cargoMetadataOf } from "../graph/collisions";
import {
  defaultFullCollectThreshold,
  lockfileExecutor,
  targetCargoMetadataKey,
} from "../graph/targets";
import {
  describeFolder,
  MissingToolError,
  type OptionalToolId,
  requireTool,
} from "../tools/optional-tools";
import { diffRelativeVariables } from "./affected";
import { inputPlacement, type TaskInputs } from "./affected-inputs";
import { contextTriple, runAffectedStatus } from "./affected-run";
import {
  baselineStatusArguments,
  collectArguments,
  type CollectionChoice,
  collectionChoice,
  collectionLockFile,
  collectionNextestArguments,
  previousRecordProblem,
  removeBeforeCollection,
  takeCollectionLock,
} from "./baseline";
import {
  type BaselineContext,
  buildBaselineContext,
  contextRecordFile,
  writeContextRecord,
} from "./baseline-context";
import { taskRunsVerbosely } from "./cargo-invocation";
import type { CargoTargetOptions } from "./command";
import { declaredOptionsOf } from "./declared-options";
import { NxTaskFilesError } from "./nx-task-files";
import { type PreparedTask, prepareTask } from "./task";
import { singleCargoEnvironment } from "./task-dotenv";
import { runCargo } from "./task-execution";
import { type PluginExecutor, projectWarnings, TaskError } from "./task-guards";
import { baselineDatabase } from "./test-mode";

const executor: PluginExecutor = {
  name: lockfileExecutor,
  shortName: "lockfile",
  declared: declaredOptionsOf(lockfileExecutor),
  serves: (target) => target === "coverage-baseline",
};

/**
 * Coverage baseline executor (`REQ-BASELINE`), hosted on `@convesoft/nx-rust:lockfile` so
 * collections never join a batch. Writes the context record only after collection succeeds.
 */
// @mara implements REQ-BASELINE
export async function collectBaseline(
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  const fail = (message: string) => {
    console.error(message);
    return { success: false };
  };
  for (const warning of projectWarnings(context)) console.warn(warning);
  let env: NodeJS.ProcessEnv;
  let prepared: PreparedTask;
  let collected: BaselineContext;
  try {
    env = singleCargoEnvironment(context);
    prepared = prepareTask(executor, options, context, env);
    checkTaskCargo(prepared.cwd, env);
    for (const warning of prepared.warnings) console.warn(warning);
    // `prepareTask` checked `cargo-affected`; also verify the tools it invokes.
    for (const tool of ["cargo-nextest", "llvm-tools"] satisfies OptionalToolId[]) {
      try {
        requireTool(
          tool,
          `the coverage collection of the ${context.targetName} target of the Cargo workspace in ${describeFolder(prepared.workspaceRoot)}`,
          { workspaceRoot: context.root, workspaces: [], env, folder: prepared.cwd },
        );
      } catch (error) {
        throw error instanceof MissingToolError
          ? new TaskError(`${prepared.task}: ${error.message}`)
          : error;
      }
    }
    collected = await collectionContext(prepared, context, env);
  } catch (error) {
    if (error instanceof UnsupportedCargoError) {
      return fail(
        `${context.projectName}:${context.targetName}: ${error.messageFor("this workspace")}`,
      );
    }
    if (error instanceof TaskError) return fail(error.message);
    throw error;
  }
  const { task, cwd, workspaceRoot } = prepared;
  const lock = takeCollectionLock(cwd);
  if ("holder" in lock) {
    return fail(
      `${task}: another collection of the coverage baseline runs in this checkout (process ${lock.holder}), which holds ${join(workspaceRoot, collectionLockFile)}. Two collections at once could leave the record of one beside the coverage of the other, so this one does not start, and the baseline and its record stay as they are. Run it again once the other has ended.`,
    );
  }
  if ("problem" in lock) {
    return fail(
      `${task}: this collection does not start, and the baseline and its record stay as they are, because, in the Cargo workspace in ${describeFolder(workspaceRoot)}, ${lock.problem}.`,
    );
  }
  try {
    const nextestArgs = collectionNextestArguments(prepared.options, {
      locked: prepared.locked,
      workspaceUnification: prepared.featureUnification === "cargo",
    });
    const verbose = taskRunsVerbosely(context);
    const threshold = prepared.options.fullCollectThreshold ?? defaultFullCollectThreshold;
    const fullCollect = prepared.options.fullCollect === true;
    // Read previous context record before removal: `--diff` retains prior rows the new record vouches for.
    const previous = fullCollect ? undefined : previousRecordProblem(cwd, collected);
    let choice: CollectionChoice | { kind: "stopped"; signal: string };
    if (fullCollect) {
      choice = { kind: "full", reason: "the option fullCollect asks for it" };
    } else if (previous !== undefined) {
      choice = { kind: "full", reason: previous };
    } else {
      const run = await runAffectedStatus(
        "nx-rust-baseline-",
        cwd,
        env,
        (file) => baselineStatusArguments(file, nextestArgs),
        verbose ? task : undefined,
      );
      choice =
        run.signal !== null
          ? { kind: "stopped", signal: run.signal }
          : collectionChoice(run, run.text, run.stderr, threshold);
    }
    if (choice.kind === "stopped") {
      return fail(
        `${task}: cargo affected status was stopped by ${choice.signal}, so no collection started, and the baseline and the record of its context stay as they are.`,
      );
    }
    if (choice.kind === "full" && !fullCollect && prepared.options.diffOnly === true) {
      console.warn(
        `${task}: collects nothing, because ${choice.reason}, which needs a full collection, and the option diffOnly leaves that to a run with --fullCollect. The baseline and the record of its context stay as they are.`,
      );
      return { success: true };
    }
    console.log(
      `${task}: ${choice.kind === "diff" ? "re-collects the coverage of the affected and new tests with cargo affected collect --diff" : "collects the coverage of every test into an empty database with cargo affected collect"}, because ${choice.reason}.`,
    );
    // Remove record (and DB on full) first; write the new record only after collection succeeds.
    removeBeforeCollection(cwd, choice.kind === "full");
    const invocationEnv = diffRelativeVariables(env);
    if (prepared.options.separateBuildDir === true) {
      invocationEnv.CARGO_BUILD_BUILD_DIR = join(cwd, "target", "affected", "build");
    }
    const succeeded = await runCargo(
      { args: collectArguments(choice.kind === "diff", nextestArgs), cwd, env: invocationEnv },
      env,
      verbose ? task : undefined,
    );
    if (!succeeded) {
      return fail(
        `${task}: cargo affected collect failed or was stopped, as its output above says, so the baseline has no record of its context (${contextRecordFile}) and every test run in affected mode runs its full suite until a collection succeeds. A failing test fails the collection too: fix it, commit, and run the target again.`,
      );
    }
    writeContextRecord(cwd, collected);
    console.log(
      `${task}: the baseline ${join(workspaceRoot, baselineDatabase)} is up to date, and ${join(workspaceRoot, contextRecordFile)} records the context it was collected in. Save both together.`,
    );
    return { success: true };
  } finally {
    lock.release();
  }
}

async function collectionContext(
  prepared: PreparedTask,
  context: ExecutorContext,
  env: NodeJS.ProcessEnv,
): Promise<BaselineContext> {
  const { task } = prepared;
  const graph = context.projectGraph;
  if (graph === undefined) {
    throw new TaskError(
      `${task}: Nx gave the executor no project graph, so the plugin cannot read the inputs of the test tasks for the record of the baseline's context. The task does not run.`,
    );
  }
  const projectsConfig = context.projectsConfigurations?.projects ?? {};
  const own = projectsConfig[context.projectName ?? ""];
  const manifest = own === undefined ? undefined : cargoMetadataOf(own)?.workspaceManifest;
  const byTarget = new Map<string, string[]>();
  for (const [name, project] of Object.entries(projectsConfig)) {
    if (manifest === undefined || cargoMetadataOf(project)?.workspaceManifest !== manifest)
      continue;
    for (const [targetName, target] of Object.entries(project.targets ?? {})) {
      const metadata = target.metadata?.[targetCargoMetadataKey] as
        | { target?: unknown }
        | undefined;
      if (metadata?.target === "test") pushMap(byTarget, targetName, name);
    }
  }
  const allInputs: TaskInputs[] = [];
  try {
    for (const [target, projects] of byTarget) {
      const placement = await inputPlacement(
        context.root,
        graph,
        context.nxJsonConfiguration,
        projects,
        target,
      );
      allInputs.push(...placement.inputs.values());
    }
  } catch (error) {
    if (error instanceof NxTaskFilesError) {
      throw new TaskError(
        `${task}: @convesoft/nx-rust cannot read the inputs of the test tasks from the installed Nx (${error.message}), which the record of the baseline's context needs. The task does not run. Use an Nx version that @convesoft/nx-rust supports.`,
      );
    }
    throw error;
  }
  const built = buildBaselineContext(
    prepared.options,
    contextTriple(prepared.cwd, env),
    allInputs,
    context.root,
    env,
  );
  if ("problem" in built) {
    throw new TaskError(
      `${task}: ${built.problem.replace("so the plugin cannot compare it with the baseline's", "so the plugin cannot record it for the baseline")}. The task does not run, and the baseline stays as it is. Make the command succeed in this environment.`,
    );
  }
  return built.context;
}
