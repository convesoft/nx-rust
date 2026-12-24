import type { ExecutorContext } from "@nx/devkit";
import { join } from "node:path";
import { formatList, messageOf, pushMap } from "../common";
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
import {
  diffRelativeVariables,
  gitChangedFiles,
  readAffectedReport,
  usableCollections,
} from "./affected";
import { inputPlacement, type TaskInputs } from "./affected-inputs";
import { contextTriple, runAffectedStatus, type StatusRunResult } from "./affected-run";
import {
  baselineStatusArguments,
  collectArguments,
  type CollectionChoice,
  collectionChoice,
  collectionLockFile,
  collectionNextestArguments,
  databaseDigest,
  previousRecordProblem,
  removeBeforeCollection,
  takeCollectionLock,
} from "./baseline";
import {
  type BaselineContext,
  buildBaselineContext,
  contextRecordFile,
  readContextRecord,
  writeContextRecord,
} from "./baseline-context";
import { taskRunsVerbosely } from "./cargo-invocation";
import type { CargoTargetOptions } from "./command";
import { coveragePaths, diffPathsProblem, workspaceTargetRoots } from "./coverage-paths";
import { declaredOptionsOf } from "./declared-options";
import {
  configuredWrapper,
  localCoverageVariables,
  resolvedMetadata,
  uninstrumentedFolders,
} from "./dependency-coverage";
import { collectorDigest, coveredExecutables } from "./executable-coverage";
import { NxTaskFilesError } from "./nx-task-files";
import { type PreparedTask, prepareTask } from "./task";
import { singleCargoEnvironment } from "./task-dotenv";
import { cargoExitCode } from "./task-execution";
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
  let wrapper: string | undefined;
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
    if (prepared.options.skipDependencyCoverage === true) {
      const configured = configuredWrapper(prepared.cwd, env);
      if ("problem" in configured) {
        throw new TaskError(
          `${prepared.task}: skipDependencyCoverage sets a rustc wrapper for the collection, which has to run the one that the repository uses, but ${configured.problem}. The task does not run, and the baseline stays as it is. Name the wrapper in RUSTC_WRAPPER, or set that variable to an empty value for none.`,
        );
      }
      wrapper = configured.wrapper;
    }
    // Before the plugin's wrapper is set, so that test runs without it match the record.
    collected = await collectionContext(prepared, context, env);
    if (wrapper !== undefined) collected.skipDependencyCoverage = true;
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
    const executableCoverage = prepared.options.executableCoverage === true;
    if (executableCoverage) collected.collector = collectorDigest(cwd, env);
    const previous = fullCollect
      ? undefined
      : previousRecordProblem(cwd, collected, executableCoverage);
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
      if (choice.kind === "diff") {
        const other = otherPathsProblem(run, cwd, context.root, env);
        if (other !== undefined) {
          choice = { kind: "full", reason: `${other}, so the coverage it holds cannot be kept` };
        }
      }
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
    let uninstrumented: string[] = [];
    if (wrapper !== undefined) {
      try {
        uninstrumented = uninstrumentedFolders(
          resolvedMetadata(cwd, env, {
            locked: prepared.locked,
            features: prepared.options.features,
          }),
        );
      } catch (error) {
        return fail(
          `${task}: skipDependencyCoverage needs the resolved dependencies of the workspace, and cargo gave none (${messageOf(error)}). No collection started, and the baseline and the record of its context stay as they are.`,
        );
      }
    }
    console.log(
      `${task}: ${choice.kind === "diff" ? "re-collects the coverage of the affected and new tests with cargo affected collect --diff" : "collects the coverage of every test into an empty database with cargo affected collect"}, because ${choice.reason}.`,
    );
    const kept = choice.kind === "diff" ? readContextRecord(cwd) : undefined;
    const before = kept === undefined ? undefined : await databaseDigest(cwd);
    // Remove record (and DB on full) first; write the new record only after collection succeeds.
    removeBeforeCollection(cwd, choice.kind === "full");
    const invocationEnv = diffRelativeVariables(env);
    if (prepared.options.separateBuildDir === true) {
      invocationEnv.CARGO_BUILD_BUILD_DIR = join(cwd, "target", "affected", "build");
    }
    if (wrapper !== undefined) {
      Object.assign(invocationEnv, localCoverageVariables(cwd, wrapper, uninstrumented));
    }
    const exitCode = await cargoExitCode(
      { args: collectArguments(choice.kind === "diff", nextestArgs), cwd, env: invocationEnv },
      env,
      verbose ? task : undefined,
    );
    if (exitCode !== 0) {
      // cargo-affected exits with 1 on its own errors, and with nextest's status once it has stored
      // coverage. An unchanged database is still what the previous record describes.
      if (
        exitCode === 1 &&
        kept !== undefined &&
        "context" in kept &&
        before !== undefined &&
        before === (await databaseDigest(cwd))
      ) {
        writeContextRecord(cwd, kept.context);
        return fail(
          `${task}: cargo affected collect failed, as its output above says, and stored nothing. The baseline and the record of its context stay as they were, so test runs in affected mode go on using them.`,
        );
      }
      return fail(
        `${task}: cargo affected collect failed or was stopped, as its output above says, so the baseline has no record of its context (${contextRecordFile}) and every test run in affected mode runs its full suite until a collection succeeds. A failing test fails the collection too: fix it, commit, and run the target again.`,
      );
    }
    if (executableCoverage) {
      const covered = coveredExecutables(cwd, env);
      // `--diff` keeps rows of tests that the last collection did not follow into a binary.
      const followed =
        kept === undefined
          ? undefined
          : new Set("context" in kept ? kept.context.executables : undefined);
      const crates =
        "problem" in covered
          ? []
          : covered.crates.filter((crate) => followed === undefined || followed.has(crate));
      collected.executables = crates;
      if ("problem" in covered) {
        console.warn(
          `${task}: the plugin cannot read which binaries the coverage follows (${covered.problem}), so a change to an input of a crate with a binary still runs every test that can start it.`,
        );
      } else {
        const left = [...covered.missing, ...covered.crates.filter((c) => !crates.includes(c))];
        if (left.length > 0) {
          console.warn(
            `${task}: executableCoverage is on, but the baseline does not show for ${formatList(left.sort())} that coverage follows each started binary, so a change to an input of ${left.length === 1 ? "that crate" : "those crates"} still runs every test that can start its binaries. Either no test starts one of them, a binary shares its source file with another target, or cargo-affected does not collect the coverage of started binaries, as version 0.4.1 on crates.io does not. After a change to either, run the target with --fullCollect.`,
          );
        }
      }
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

/**
 * Why `--diff` could file its rows from another folder than the rows it keeps. A test that keeps
 * such a row would then never be selected.
 */
function otherPathsProblem(
  run: StatusRunResult,
  cwd: string,
  root: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const roots = workspaceTargetRoots(cwd, env);
  if ("problem" in roots) return roots.problem;
  const paths = coveragePaths(cwd, roots.targets, env);
  if ("problem" in paths) return paths.problem;
  if (paths.gitPrefix === "") return undefined;
  const status = readAffectedReport(run, run.text, run.stderr);
  if ("problem" in status) return status.problem;
  const changed = gitChangedFiles(cwd, root, usableCollections(status.report), env);
  if ("problem" in changed) return `git cannot name the changed files: ${changed.problem}`;
  return diffPathsProblem(status.report, changed.fromTop, paths);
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
