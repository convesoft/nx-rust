import type { ExecutorContext } from "@nx/devkit";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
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
  type AffectedReport,
  diffRelativeVariables,
  gitChangedFiles,
  readAffectedReport,
  usableCollections,
} from "./affected";
import { type InputPlacement, inputPlacement, type TaskInputs } from "./affected-inputs";
import { contextTriple, runAffectedStatus, type StatusRunResult } from "./affected-run";
import {
  baselineStatusArguments,
  collectArguments,
  type CollectionChoice,
  collectionChoice,
  collectionLockFile,
  collectionNextestArguments,
  databaseDigest,
  plannedTestFiltersets,
  previousRecordProblem,
  removeBeforeCollection,
  setBaselineAside,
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
import {
  type CoveragePaths,
  coveragePaths,
  diffPathsProblem,
  workspaceTargetRoots,
} from "./coverage-paths";
import { declaredOptionsOf } from "./declared-options";
import {
  configuredWrapper,
  localCoverageVariables,
  resolvedMetadata,
  uninstrumentedFolders,
} from "./dependency-coverage";
import { collectorDigest, coveredExecutables } from "./executable-coverage";
import { NxTaskFilesError } from "./nx-task-files";
import { type DiffCollection, hasUncommittedFiles, remainingChanges } from "./remaining-changes";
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
  let placements: ReadonlyMap<string, InputPlacement>;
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
    ({ collected, placements } = await collectionContext(prepared, context, env));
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
    const isOpenElsewhere = () => existsSync(join(cwd, `${baselineDatabase}-wal`));
    let choice: CollectionChoice | { kind: "stopped"; signal: string };
    let diffCollection: DiffCollection | undefined;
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
        const basis = diffBasis(run, cwd, context.root, env);
        if ("problem" in basis) {
          choice = {
            kind: "full",
            reason: `${basis.problem}, so the coverage it holds cannot be kept`,
          };
        } else if (basis.report !== undefined) {
          const { members, paths, report } = basis;
          const { workspaceRoot } = prepared;
          diffCollection = { context, cwd, workspaceRoot, env, members, paths, report, placements };
        }
      }
    }
    // status settles what an earlier process left, so this one is still running.
    if (choice.kind !== "stopped" && !fullCollect && previous === undefined && isOpenElsewhere()) {
      return fail(
        `${task}: another process has ${join(workspaceRoot, baselineDatabase)} open (it has a -wal file), so no collection started, and the baseline and the record of its context stay as they are. Close it and run the target again.`,
      );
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
    const invocationEnv = diffRelativeVariables(env);
    if (prepared.options.separateBuildDir === true) {
      invocationEnv.CARGO_BUILD_BUILD_DIR = join(cwd, "target", "affected", "build");
    }
    if (wrapper !== undefined) {
      Object.assign(invocationEnv, localCoverageVariables(cwd, wrapper, uninstrumented));
    }
    const collect = (kind: CollectionChoice["kind"], reason: string) => {
      console.log(
        `${task}: ${kind === "diff" ? "re-collects the coverage of the affected and new tests with cargo affected collect --diff" : "collects the coverage of every test into an empty database with cargo affected collect"}, because ${reason}.`,
      );
      const planned =
        kind === "diff" ? plannedTestFiltersets(diffCollection?.report.selected ?? [], env) : [];
      return cargoExitCode(
        {
          args: collectArguments(kind === "diff", [...nextestArgs, ...planned]),
          cwd,
          env: invocationEnv,
        },
        env,
        verbose ? task : undefined,
      );
    };
    const store = (record: BaselineContext, warning?: string) => {
      if (warning !== undefined) console.warn(warning);
      writeContextRecord(cwd, record);
      if (isOpenElsewhere()) {
        return fail(
          `${task}: the coverage is collected, but another process has ${join(workspaceRoot, baselineDatabase)} open (it has a -wal file), so the file may miss rows, and affected runs take the full suite. Close it and run the target again.`,
        );
      }
      console.log(
        `${task}: the baseline ${join(workspaceRoot, baselineDatabase)} is up to date, and ${join(workspaceRoot, contextRecordFile)} records the context it was collected in. Save both together.`,
      );
      return { success: true };
    };
    const lost = () =>
      fail(
        `${task}: cargo affected collect failed or was stopped, as its output above says, so the baseline has no record of its context (${contextRecordFile}) and every test run in affected mode runs its full suite until a collection succeeds. A failing test fails the collection too: fix it, commit, and run the target again.`,
      );
    const recorded = (kept?: BaselineContext) =>
      executableCoverage
        ? withExecutables(task, collected, kept, cwd, env)
        : { record: collected, warning: undefined };
    // For a baseline that is still valid, which a failed collection must not lose.
    const collectInstead = async (reason: string, valid: BaselineContext) => {
      const aside = setBaselineAside(cwd, valid);
      let stored = false;
      try {
        if ((await collect("full", reason)) === 0) {
          const { record, warning } = recorded();
          const result = store(record, warning);
          stored = true;
          return result;
        }
      } finally {
        if (stored) aside.discard();
        else aside.restore();
      }
      return fail(
        `${task}: the full collection failed or was stopped, as its output above says. The earlier baseline and the record of its context are back, so test runs in affected mode go on using them. A failing test fails the collection too: fix it, commit, and run the target again.`,
      );
    };

    if (choice.kind === "full") {
      removeBeforeCollection(cwd, true);
      if ((await collect("full", choice.reason)) !== 0) return lost();
      const { record, warning } = recorded();
      return store(record, warning);
    }

    const previousRecord = readContextRecord(cwd);
    if ("problem" in previousRecord) return fail(`${task}: ${previousRecord.problem}.`);
    const kept = previousRecord.context;
    const diffOnly = prepared.options.diffOnly === true;
    const remaining = (stage: "before" | "after", record: BaselineContext) =>
      diffCollection === undefined
        ? { reason: undefined }
        : remainingChanges(
            diffCollection,
            stage,
            executableCoverage ? (record.executables ?? []) : [],
          );
    // cargo-affected refuses such a tree, and leaves the baseline as it is.
    const refuses = diffCollection !== undefined && hasUncommittedFiles(diffCollection);
    const foreseen = diffOnly || refuses ? { reason: undefined } : remaining("before", kept);
    if ("reason" in foreseen && foreseen.reason !== undefined) {
      return await collectInstead(foreseen.reason, kept);
    }

    const before = databaseDigest(cwd);
    // Write the new record only after collection succeeds.
    removeBeforeCollection(cwd, false);
    const exitCode = await collect("diff", choice.reason);
    // cargo-affected exits with 1 on its own errors, and with nextest's status once it has stored
    // coverage. Unchanged rows are still what the previous record describes.
    const storedNothing = exitCode === 1 && before !== undefined && before === databaseDigest(cwd);
    if (exitCode !== 0 && !storedNothing) return lost();
    const { record, warning } = storedNothing
      ? { record: kept, warning: undefined }
      : recorded(kept);
    const left = storedNothing && refuses ? { reason: undefined } : remaining("after", record);
    if ("problem" in left) {
      if (!isOpenElsewhere()) {
        console.warn(
          `${task}: the plugin cannot tell whether affected runs still take whole crates after cargo affected collect --diff (${left.problem}).`,
        );
      }
    }
    const reason = "reason" in left ? left.reason : undefined;
    if (reason !== undefined && !diffOnly) return await collectInstead(reason, record);
    if (reason !== undefined) {
      console.warn(
        `${task}: ${reason}. That needs a full collection, which the option diffOnly leaves to a run with --fullCollect.`,
      );
    }
    if (storedNothing) {
      writeContextRecord(cwd, kept);
      return fail(
        `${task}: cargo affected collect failed, as its output above says, and stored nothing. The baseline and the record of its context stay as they were, so test runs in affected mode go on using them.`,
      );
    }
    return store(record, warning);
  } finally {
    lock.release();
  }
}

/** Adds the crates whose started binaries the baseline's coverage follows to the record. */
function withExecutables(
  task: string,
  collected: BaselineContext,
  kept: BaselineContext | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { record: BaselineContext; warning?: string } {
  const covered = coveredExecutables(cwd, env);
  if ("problem" in covered) {
    return {
      record: { ...collected, executables: [] },
      warning: `${task}: the plugin cannot read which binaries the coverage follows (${covered.problem}), so a change to an input of a crate with a binary still runs every test that can start it.`,
    };
  }
  // `--diff` keeps rows of tests that the last collection did not follow into a binary.
  const followed = kept === undefined ? undefined : new Set(kept.executables);
  const executables = covered.crates.filter(
    (crate) => followed === undefined || followed.has(crate),
  );
  const record = { ...collected, executables };
  const left = [...covered.missing, ...covered.crates.filter((c) => !executables.includes(c))];
  return left.length === 0
    ? { record }
    : {
        record,
        warning: `${task}: executableCoverage is on, but the baseline does not show for ${formatList(left.sort())} that coverage follows each started binary, so a change to an input of ${left.length === 1 ? "that crate" : "those crates"} still runs every test that can start its binaries. Either no test starts one of them, a binary shares its source file with another target, or cargo-affected does not collect the coverage of started binaries, as version 0.4.1 on crates.io does not. After a change to either, run the target with --fullCollect.`,
      };
}

/**
 * What a `--diff` collection rests on, or why it could file its rows from another folder than the
 * rows it keeps. A test that keeps such a row would then never be selected.
 */
function diffBasis(
  run: StatusRunResult,
  cwd: string,
  root: string,
  env: NodeJS.ProcessEnv,
):
  | { members: CargoPackage[]; paths: CoveragePaths; report: AffectedReport | undefined }
  | { problem: string } {
  const roots = workspaceTargetRoots(cwd, env);
  if ("problem" in roots) return roots;
  const paths = coveragePaths(cwd, roots.targets, env);
  if ("problem" in paths) return paths;
  const status = readAffectedReport(run, run.text, run.stderr);
  if (paths.gitPrefix === "") {
    return {
      members: roots.packages,
      paths,
      report: "problem" in status ? undefined : status.report,
    };
  }
  if ("problem" in status) return status;
  const changed = gitChangedFiles(cwd, root, usableCollections(status.report), env);
  if ("problem" in changed) {
    return { problem: `git cannot name the changed files: ${changed.problem}` };
  }
  const other = diffPathsProblem(status.report, changed.fromTop, paths);
  return other === undefined
    ? { members: roots.packages, paths, report: status.report }
    : { problem: other };
}

async function collectionContext(
  prepared: PreparedTask,
  context: ExecutorContext,
  env: NodeJS.ProcessEnv,
): Promise<{ collected: BaselineContext; placements: ReadonlyMap<string, InputPlacement> }> {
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
  const placements = new Map<string, InputPlacement>();
  try {
    for (const [target, projects] of byTarget) {
      const placement = await inputPlacement(
        context.root,
        graph,
        context.nxJsonConfiguration,
        projects,
        target,
      );
      placements.set(target, placement);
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
  return { collected: built.context, placements };
}
