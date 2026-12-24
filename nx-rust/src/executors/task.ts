import type { ExecutorContext } from "@nx/devkit";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BuildRecordSource } from "../graph/build-records";
import { cargoMetadataOf } from "../graph/collisions";
import { commandDigestFolder, digestFolder } from "../graph/lockfile-task";
import { uncachedByDesign } from "../graph/outputs";
import type { TestRunner } from "../graph/settings";
import {
  cachedTargets,
  type InferredTargetName,
  type TargetCargoMetadata,
  targetCargoMetadataKey,
} from "../graph/targets";
import {
  describeFolder,
  MissingToolError,
  type OptionalToolId,
  requireTool,
} from "../tools/optional-tools";
import { printCommand, taskRunsVerbosely } from "./cargo-invocation";
import {
  type CargoTargetOptions,
  junitFolderOption,
  pluginVersionOption,
  runsNextest,
  selectedTestTarget,
  withToolConfiguration,
} from "./command";
import { heldMembers } from "./digests";
import { type GroupInvocation, groupInvocations } from "./group-invocations";
import { hasLibrary } from "./group-run";
import { type PlannedGroup, planGroups } from "./groups";
import { type NapiTask, NapiTaskError, prepareNapiTask } from "./napi-build";
import {
  junitReportFailure,
  keepCrateReports,
  removeCrateReports,
  removeToolConfiguration,
  writeToolConfiguration,
} from "./nextest";
import { commandIdOf, recordedNxCommand } from "./nx-command";
import { failedInputWarnings, incompleteProbe } from "./runtime-input-check";
import { sharedArtifact, sharedArtifactMessage } from "./shared-artifacts";
import { sharedBuildFolders } from "./stage";
import { runTargetGroup } from "./staged-run";
import { singleCargoEnvironment } from "./task-dotenv";
import { checksAfterCargo, hakariCheckFailure, runCargo } from "./task-execution";
import {
  checkBuildOrder,
  checkHakariDependency,
  checkOptionTriple,
  checkPickedTriples,
  configuredOptions,
  type DigestStep,
  graphTaskOf,
  keyHoldsDigests,
  lockedMode,
  namesTriple,
  type PluginExecutor,
  projectWarnings,
  targetMetadata,
  TaskError,
} from "./task-guards";
import { OptionError, type TaskOptions, taskOptions } from "./task-options";
import {
  invalidTestModeMessage,
  type TestMode,
  testMode,
  testModeNote,
  testModeText,
} from "./test-mode";
import { prepareWasmTask, type WasmTask, WasmTaskError } from "./wasm-build";

export {
  checksAfterCargo,
  type GroupInvocation,
  groupInvocations,
  type PluginExecutor,
  projectWarnings,
  TaskError,
};

const renamedProfiles: Readonly<Record<string, string>> = {
  dev: "no profile: dev is cargo's default profile, whose folder is debug",
  test: "no profile, which builds the dev profile into the same folder, debug, or a custom profile that inherits from test",
  bench:
    "the profile release, whose folder cargo uses for bench too, or a custom profile that inherits from bench",
};

const targetTools: Partial<Record<InferredTargetName, OptionalToolId>> = {
  audit: "cargo-audit",
  deny: "cargo-deny",
  "hakari-check": "cargo-hakari",
  "coverage-baseline": "cargo-affected",
};

// Runs a single inferred task using the same guards, staging, and post-checks as a batch.
// @mara implements REQ-CARGO-UNCHANGED
// @mara implements REQ-NO-MANIFEST-WRITES
// @mara implements REQ-VERBOSE-COMMAND
// @mara implements REQ-STABLE-FEATURES
export async function runTask(
  executor: PluginExecutor,
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  for (const warning of projectWarnings(context, options)) {
    console.warn(warning);
  }
  let prepared: PreparedTask;
  let planned: PlannedGroup<PreparedTask>;
  let invocation: GroupInvocation;
  let env: NodeJS.ProcessEnv;
  try {
    env = singleCargoEnvironment(context);
    prepared = prepareTask(executor, options, context, env);
    const graphTask = prepared.target === "build" ? graphTaskOf(context) : undefined;
    const refused =
      graphTask === undefined
        ? undefined
        : sharedBuildFolders([graphTask.id], context).get(graphTask.id);
    if (refused !== undefined) throw new TaskError(refused);
    [planned] = planGroups([[prepared]]);
    const [finished] = groupInvocations([prepared], context.root, planned.selection);
    if (typeof finished === "string") throw new TaskError(finished);
    invocation = finished;
  } catch (error) {
    if (error instanceof TaskError) {
      console.error(error.message);
      return { success: false };
    }
    throw error;
  }
  for (const warning of prepared.warnings) {
    console.warn(warning);
  }
  if (prepared.testMode?.note !== undefined) console.warn(prepared.testMode.note);
  if (planned.selection.kind === "alone" && planned.selection.note !== undefined) {
    console.warn(planned.selection.note);
  }
  const task = `${context.projectName ?? ""}:${context.targetName ?? ""}`;
  const verbose = taskRunsVerbosely(context);
  // Whole-workspace builds, napi/wasm post-processing, and affected test selection run through runTargetGroup.
  if (
    planned.selection.kind === "workspace" ||
    prepared.napi !== undefined ||
    prepared.wasm !== undefined ||
    prepared.testMode?.selects === true
  ) {
    const [result] = await runTargetGroup(
      [{ prepared, invocation, context }],
      planned.selection,
      verbose,
    );
    if (result.output !== "") {
      await new Promise<void>((resolve) =>
        process.stdout.write(`${result.output}\n`, () => resolve()),
      );
    }
    return { success: result.success };
  }
  const reports = [prepared];
  const [stale] = removeCrateReports(reports);
  if (stale !== undefined) {
    console.error(junitReportFailure(task, stale));
    return { success: false };
  }
  for (const step of invocation.steps.filter(
    (entry) => entry.kind !== "doctests" || hasLibrary(invocation.package),
  )) {
    if (runsNextest(step)) {
      const configuration = writeToolConfiguration();
      try {
        if (verbose) await printCommand(task, { ...invocation, args: step.args });
        const args = withToolConfiguration(step.args, configuration.file);
        const passed = await runCargo({ ...invocation, args }, env);
        const [problem] = keepCrateReports(configuration.report, reports);
        if (problem !== undefined) console.error(junitReportFailure(task, problem));
        if (!passed || problem !== undefined) return { success: false };
      } finally {
        removeToolConfiguration(configuration);
      }
      continue;
    }
    if (!(await runCargo({ ...invocation, args: step.args }, env, verbose ? task : undefined))) {
      if (prepared.target === "hakari-check") {
        console.error(hakariCheckFailure(task, step.args));
      }
      return { success: false };
    }
  }
  const [{ failures, warnings }] = await checksAfterCargo([{ invocation, context }]);
  for (const warning of warnings) console.warn(warning);
  for (const failure of failures) console.error(failure);
  return { success: failures.length === 0 };
}

export interface PreparedTask {
  task: string;
  target: InferredTargetName;
  options: CargoTargetOptions;
  binaryArguments: string[];
  warnings: string[];
  locked: boolean;
  workspaceRoot: string;
  cwd: string;
  crate?: string;
  manifest?: string;
  digests?: DigestStep;
  artifactCheck?: TargetCargoMetadata;
  records?: BuildRecordSource;
  napi?: NapiTask;
  wasm?: WasmTask;
  /** True when the target's own config sets a feature set, forcing a solo group. */
  ownFeatureSet?: boolean;
  testRunner?: TestRunner;
  featureUnification?: "hakari" | "cargo" | "workspace-build";
  hakariPlatforms?: string[];
  testMode?: { mode: TestMode; selects: boolean; note?: string };
  /** Absolute path at which a nextest run keeps the crate's JUnit report. */
  junitReport?: string;
  hakariPackage?: string;
  env: NodeJS.ProcessEnv;
}

// Runs pre-cargo guards (key integrity, cache, build order, lockfile/hakari deps, tools, probes).
// Cache/key and ordering guards run before optional tool checks.
// @mara implements REQ-CACHE-OUTPUTS
// @mara implements REQ-METADATA-OVERRIDES
// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-TEST-MODE-KEY
export function prepareTask(
  executor: PluginExecutor,
  options: CargoTargetOptions,
  context: ExecutorContext,
  env: NodeJS.ProcessEnv,
): PreparedTask {
  const projectName = context.projectName ?? "";
  const targetName = context.targetName ?? "";
  const task = `${projectName}:${targetName}`;
  const metadata = targetMetadata(context.target?.metadata?.[targetCargoMetadataKey]);
  if (metadata === undefined || !executor.serves(metadata.target)) {
    throw new TaskError(
      `${task}: ${executor.name} runs only the targets that @convesoft/nx-rust infers for a crate or a Cargo workspace, and ${task} is not one of them. To run another cargo command, define a target with a "command" under a name of its own.`,
    );
  }
  const cached = context.target?.cache === true;
  const isBuildOrDoc = metadata.target === "build" || metadata.target === "doc";
  const uncached =
    metadata.uncached ??
    (cachedTargets.has(metadata.target)
      ? undefined
      : (uncachedByDesign[metadata.target] ?? "the plugin does not cache this target"));
  if (cached && uncached !== undefined) {
    throw new TaskError(
      [
        `${task}: the configuration of this target sets "cache": true, but @convesoft/nx-rust leaves \`${metadata.target}\` uncached in this project, because ${uncached}. The task does not run, so that Nx stores no result for it.`,
        `The setting comes from the workspace's configuration: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry. If it is a \`targetDefaults\` entry in nx.json, add a \`filter\` to it or add an empty entry keyed by "${context.target.executor ?? executor.name}".`,
      ].join("\n"),
    );
  }
  if (
    cached &&
    (metadata.target === "build" ||
      metadata.target === "doc" ||
      (metadata.target === "test" && metadata.waitsForBuild === true))
  ) {
    const cachedTask = { task, project: projectName, target: metadata.target };
    const shared = sharedArtifact(context.projectsConfigurations?.projects ?? {}, cachedTask);
    if (shared !== undefined) {
      throw new TaskError(sharedArtifactMessage(cachedTask, shared));
    }
  }
  if (isBuildOrDoc) {
    const replacement =
      options.profile === undefined ? undefined : renamedProfiles[options.profile];
    if (replacement !== undefined) {
      throw new TaskError(
        `${task}: the profile ${options.profile} puts cargo's artifacts in the folder of another profile, which @convesoft/nx-rust cannot name for the cache. Build with ${replacement}.`,
      );
    }
    if (cached && namesTriple(options)) {
      checkOptionTriple(task, metadata.target, options.targetTriple as string, context, env);
    }
    if (cached && !namesTriple(options) && metadata.tripleProblem !== undefined) {
      throw new TaskError(
        `${task}: ${metadata.tripleProblem}, and this run of the cached ${metadata.target} names no triple in the targetTriple option. Run it with the triple that the target's options give, and remove what clears the option for this run, such as a configuration, a project.json, a targetDefaults entry or a value on the command line; \`nx show target ${task} --json\` shows where each option comes from. The task does not run, so that Nx stores no result for it.`,
      );
    }
  }
  const project = context.projectsConfigurations?.projects?.[projectName];
  const cargo = project === undefined ? undefined : cargoMetadataOf(project);
  if (cargo === undefined) {
    throw new TaskError(
      `${task}: the project carries no Cargo workspace in its metadata, which @convesoft/nx-rust gives each project that it creates. Make sure that a project.json or package.json in the folder ${project?.root ?? projectName} does not replace the project's "metadata".`,
    );
  }
  const locked = lockedMode(metadata.locked, env.NX_RUST_LOCKED);
  const strategy = cargo.featureUnification ?? "workspace-build";
  const configured = configuredOptions(context);
  let examined: TaskOptions;
  try {
    examined = taskOptions({
      task,
      target: metadata.target,
      executor,
      options: options as Record<string, unknown>,
      configured,
      graphTask: graphTaskOf(context),
      record: recordedNxCommand(env),
      workspaceRoot: context.root,
    });
  } catch (error) {
    // Convert OptionError into TaskError so single/batch runners report a clean failure.
    throw error instanceof OptionError ? new TaskError(error.message) : error;
  }
  const given = examined.options.pluginVersion;
  if (given !== undefined && !isDeepStrictEqual(given, configured[pluginVersionOption])) {
    throw new TaskError(
      `${task}: this run gives the option "pluginVersion" the value ${JSON.stringify(given)}, but only @convesoft/nx-rust sets that option, to carry its version into the cache key. The value comes from the command line, such as --pluginVersion, or from a task that forwards its options to this one: leave it out. The task does not run, so that Nx stores no result for it.`,
    );
  }
  const reports = examined.options.junitFolder;
  // Nx declares the report below the folder that a run gives, and may read that value differently.
  if (
    metadata.junitRoot !== undefined &&
    !isDeepStrictEqual(reports, configured[junitFolderOption])
  ) {
    throw new TaskError(
      `${task}: this run gives the option "junitFolder" the value ${JSON.stringify(reports)}, but only @convesoft/nx-rust sets that option, to keep the JUnit reports of each configuration apart. The value comes from the command line, such as --junitFolder, or from a task that forwards its options to this one, as "options": "forward" in dependsOn does between two configurations: leave it out. The task does not run, so that it replaces no other report.`,
    );
  }
  if (metadata.target === "test") {
    const roots =
      metadata.waitsForBuilds ??
      (metadata.waitsForBuild === true && project !== undefined ? [project.root] : []);
    if (roots.length > 0) checkBuildOrder(task, context, roots);
  }
  const workspaceRoot = dirname(cargo.workspaceManifest);
  const cwd = join(context.root, workspaceRoot);
  if (isBuildOrDoc && cached && !namesTriple(options)) {
    checkPickedTriples(task, metadata, cwd, context.root, env);
  }
  const lockfile = join(cwd, "Cargo.lock");
  const folder = join(context.root, digestFolder(workspaceRoot));
  const commandId = commandIdOf(env);
  const commandFolder =
    commandId === ""
      ? undefined
      : join(context.root, commandDigestFolder(workspaceRoot, commandId));
  let digests: DigestStep | undefined;
  if (metadata.target === "lockfile") {
    digests = { kind: "write", lockfile, folder, commandFolder, members: metadata.members ?? [] };
  } else if (metadata.digests !== undefined) {
    const lockfileTask = keyHoldsDigests(context, cargo.workspaceManifest, env);
    if (lockfileTask !== undefined) {
      const members = heldMembers(
        metadata.digests,
        metadata.everyDigest === true,
        lockfileTask.members,
      );
      if (members === undefined) {
        throw new TaskError(
          `${task}: the cache key of this task holds the digests of every member of its Cargo workspace, ${workspaceRoot === "." ? "at the repository root" : `in ${workspaceRoot}`}, but the metadata of the lockfile task ${lockfileTask.id} names no member, so nx-rust cannot check them after cargo's call. The task does not run, so that Nx stores no result for it. Run \`nx reset\` so that Nx creates the project graph again.`,
        );
      }
      // Under `hakari`, shared commands verify every workspace member's digest after cargo.
      const sharedMembers =
        strategy === "hakari"
          ? heldMembers(metadata.digests, true, lockfileTask.members)
          : undefined;
      if (strategy === "hakari" && sharedMembers === undefined) {
        throw new TaskError(
          `${task}: this task compares the digests of every member of its Cargo workspace, ${workspaceRoot === "." ? "at the repository root" : `in ${workspaceRoot}`}, after a cargo command that it shares with other crates, but the metadata of the lockfile task ${lockfileTask.id} names no member, so nx-rust cannot check them after cargo's call. The task does not run, so that Nx stores no result for it. Run \`nx reset\` so that Nx creates the project graph again.`,
        );
      }
      if (strategy === "hakari" && metadata.target !== "doc") {
        checkHakariDependency(context, cargo.workspaceManifest);
      }
      digests = {
        kind: "check",
        task,
        lockfile,
        folder,
        commandFolder,
        members,
        ...(sharedMembers === undefined ? {} : { sharedMembers }),
        workspace: workspaceRoot,
      };
    }
  }
  let testModeDecision: PreparedTask["testMode"];
  if (
    metadata.target === "test" &&
    metadata.affectedTests !== true &&
    examined.options.affectedTests === true
  ) {
    throw new TaskError(
      `${task}: this run sets "affectedTests" to true, as --affectedTests=true on the command line does, but the Cargo workspace in ${cargo.workspaceManifest} does not use the selection of affected tests, so the option can only turn it off. Remove it, or turn selection on with affectedTests = true under [workspace.metadata.nx] in ${cargo.workspaceManifest}. The task does not run, so that Nx stores no result for it.`,
    );
  }
  if (metadata.target === "test" && metadata.affectedTests === true) {
    const mode = testMode(env, cwd);
    if (mode.kind === "invalid") throw new TaskError(invalidTestModeMessage(task, mode.value));
    const optedOut = examined.options.affectedTests === false;
    const selectedTarget = selectedTestTarget("test", examined.options);
    const selects = mode.kind === "affected" && !optedOut && selectedTarget === undefined;
    const neededBy = `the selection of affected tests of the ${targetName} target of ${cargo.packageName ?? projectName}, whose Cargo workspace in ${describeFolder(workspaceRoot)} turns it on (affectedTests), in test mode ${testModeText(mode)}`;
    let missing: string | undefined;
    try {
      requireTool("cargo-affected", neededBy, {
        workspaceRoot: context.root,
        workspaces: [],
        env,
        folder: cwd,
      });
    } catch (error) {
      if (!(error instanceof MissingToolError)) throw error;
      if (selects) throw new TaskError(`${task}: ${error.message}`);
      missing =
        selectedTarget === undefined
          ? `${task}: warning: cargo-affected is not installed, which the selection of affected tests in this workspace needs in test mode affected; this run is in test mode ${testModeText(mode)} and runs the full suite without it. ${error.tool.install}`
          : `${task}: warning: cargo-affected is not installed, which the selection of affected tests in this workspace needs in test mode affected; this task runs the test target ${JSON.stringify(selectedTarget)} that its option test names, which needs no selection. ${error.tool.install}`;
    }
    const note = [testModeNote(task, mode, optedOut, selectedTarget), missing]
      .filter((line) => line !== undefined)
      .join("\n");
    testModeDecision = { mode, selects, ...(note === "" ? {} : { note }) };
  }
  let napi: NapiTask | undefined;
  if (metadata.target === "napi-build" && cargo.packageName !== undefined) {
    try {
      napi = prepareNapiTask(
        task,
        cargo.packageName,
        metadata,
        join(context.root, project?.root ?? ""),
        cwd,
        env,
        cached,
        context.root,
      );
    } catch (error) {
      throw error instanceof NapiTaskError ? new TaskError(error.message) : error;
    }
  }
  let wasm: WasmTask | undefined;
  if (metadata.target === "wasm-build" && cargo.packageName !== undefined) {
    try {
      wasm = prepareWasmTask(
        task,
        cargo.packageName,
        metadata,
        join(context.root, project?.root ?? ""),
        cwd,
        env,
        examined.options,
        context.root,
        metadata.digests?.find((member) => member.name === cargo.packageName)?.version,
      );
    } catch (error) {
      throw error instanceof WasmTaskError ? new TaskError(error.message) : error;
    }
  }
  const nextest = metadata.target === "test" && metadata.testRunner === "nextest";
  const tool = nextest ? "cargo-nextest" : targetTools[metadata.target];
  if (tool !== undefined) {
    const neededBy = nextest
      ? `the ${targetName} target of ${cargo.packageName ?? projectName}, whose Cargo workspace in ${describeFolder(workspaceRoot)} uses the nextest runner (testRunner)`
      : `the ${targetName} target of the Cargo workspace in ${describeFolder(workspaceRoot)}`;
    try {
      requireTool(tool, neededBy, {
        workspaceRoot: context.root,
        workspaces: [],
        env,
        folder: cwd,
      });
    } catch (error) {
      throw error instanceof MissingToolError ? new TaskError(`${task}: ${error.message}`) : error;
    }
  }
  if (cached && env.NX_SKIP_NX_CACHE !== "true" && incompleteProbe(context, commandId)) {
    throw new TaskError(
      `${task}: a runtime input did not finish while Nx computed the cache key. Check that sh can run and write to .nx/workspace-data, or retry with --skip-nx-cache.`,
    );
  }
  return {
    task,
    target: metadata.target,
    options: examined.options,
    binaryArguments: examined.binaryArguments,
    // Computed last so probe warnings only run once all failing guards pass.
    warnings: [
      ...examined.warnings,
      ...failedInputWarnings(task, context.target?.inputs, context.root, env),
    ],
    locked,
    workspaceRoot,
    cwd,
    ...(cargo.packageName === undefined
      ? {}
      : { crate: cargo.packageName, manifest: cargo.manifest }),
    ...(digests === undefined ? {} : { digests }),
    ...(isBuildOrDoc && cached && metadata.artifactDirectory !== undefined
      ? { artifactCheck: metadata }
      : {}),
    ...((metadata.target === "build" ||
      metadata.target === "napi-build" ||
      metadata.target === "wasm-build") &&
    metadata.records !== undefined
      ? { records: metadata.records }
      : {}),
    ...(napi === undefined ? {} : { napi }),
    ...(wasm === undefined ? {} : { wasm }),
    ...(setsFeatureSet(context.target?.options) ? { ownFeatureSet: true } : {}),
    ...(nextest ? { testRunner: "nextest" as const } : {}),
    ...(nextest &&
    metadata.junitRoot !== undefined &&
    examined.options.junitFolder !== undefined &&
    cargo.packageName !== undefined
      ? {
          junitReport: resolve(
            context.root,
            metadata.junitRoot,
            examined.options.junitFolder,
            `${cargo.packageName}.xml`,
          ),
        }
      : {}),
    ...(testModeDecision === undefined ? {} : { testMode: testModeDecision }),
    featureUnification: strategy,
    ...(cargo.hakariPlatforms === undefined ? {} : { hakariPlatforms: cargo.hakariPlatforms }),
    ...(typeof cargo.hakariPackage === "string" ? { hakariPackage: cargo.hakariPackage } : {}),
    env,
  };
}

function setsFeatureSet(options: Record<string, unknown> | undefined): boolean {
  if (options === undefined) return false;
  const { features, allFeatures, noDefaultFeatures } = options;
  return (
    (Array.isArray(features) && features.length > 0) ||
    (typeof features === "string" && features !== "") ||
    allFeatures === true ||
    noDefaultFeatures === true
  );
}
