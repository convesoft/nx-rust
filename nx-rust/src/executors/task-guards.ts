import type { ExecutorContext, Task } from "@nx/devkit";
import { dirname, join } from "node:path";
import { hostTriple } from "../cargo/host-triple";
import type { PackageVersion } from "../cargo/lockfile";
import {
  configuredTriples,
  describeFolders,
  describeTriples,
  optionTripleReason,
  type PickedTriples,
  pickedTriples,
  pickText,
  samePick,
  tripleSource,
  unnamedTripleProblem,
} from "../cargo/target-triples";
import { isRecord } from "../common";
import type { BuildRecordSource } from "../graph/build-records";
import { cargoMetadataOf } from "../graph/collisions";
import { runIdVariable } from "../graph/lockfile-task";
import {
  type InferredTargetName,
  inferredTargetNames,
  type TargetCargoMetadata,
  targetCargoMetadataKey,
} from "../graph/targets";
import type { CargoTargetOptions } from "./command";
import type { DigestCheck, DigestWrite } from "./digests";
import { readyUrlProducers, type TaskShape } from "./task-env";
import type { ExecutorOptions } from "./task-options";

/** A problem that stops a task before cargo runs; its message is what the task prints. */
export class TaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskError";
  }
}

export interface PluginExecutor extends ExecutorOptions {
  serves(target: InferredTargetName): boolean;
}

export type DigestStep = ({ kind: "write" } & DigestWrite) | ({ kind: "check" } & DigestCheck);

export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// Task-graph edges are objects with `id` (older graphs held the id string directly).
export function dependencyIds(edges: readonly unknown[] | undefined): string[] {
  return (edges ?? []).flatMap((edge) => {
    const id =
      typeof edge === "string"
        ? edge
        : isRecord(edge) && typeof edge.id === "string"
          ? edge.id
          : undefined;
    return id === undefined ? [] : [id];
  });
}

export function singleTaskShape(context: ExecutorContext): TaskShape {
  const task = graphTaskOf(context);
  const producers =
    task === undefined || context.taskGraph === undefined || context.projectGraph === undefined
      ? []
      : readyUrlProducers(task.id, context.taskGraph, context.projectGraph);
  return { configuration: context.configurationName, readyUrlDependency: producers.length > 0 };
}

function workspaceDependency(
  context: ExecutorContext,
  graphTask: Task,
  workspaceManifest: string,
  targetName: InferredTargetName,
): { id: string; metadata: TargetCargoMetadata } | undefined {
  const projects = context.projectsConfigurations?.projects ?? {};
  for (const id of dependencyIds(context.taskGraph?.dependencies?.[graphTask.id])) {
    const dep = context.taskGraph?.tasks?.[id]?.target;
    const project = dep === undefined ? undefined : projects[dep.project];
    const metadata = targetMetadata(
      project?.targets?.[dep?.target ?? ""]?.metadata?.[targetCargoMetadataKey],
    );
    if (
      metadata?.target === targetName &&
      project !== undefined &&
      cargoMetadataOf(project)?.workspaceManifest === workspaceManifest
    ) {
      return { id, metadata };
    }
  }
  return undefined;
}

// Returns the workspace's lockfile dependency when digests must be checked after cargo.
// Runs with `NX_RUST_RUN_ID` (--exclude-task-dependencies) or outside a task graph skip the check.
// @mara implements REQ-EXTERNAL-DEPS
export function keyHoldsDigests(
  context: ExecutorContext,
  workspaceManifest: string,
  env: NodeJS.ProcessEnv,
): { id: string; members?: PackageVersion[] } | undefined {
  if ((env[runIdVariable] ?? "") !== "") return undefined;
  const graphTask = graphTaskOf(context);
  if (graphTask === undefined) return undefined;
  const found = workspaceDependency(context, graphTask, workspaceManifest, "lockfile");
  if (found !== undefined) {
    return {
      id: found.id,
      ...(found.metadata.members === undefined ? {} : { members: found.metadata.members }),
    };
  }
  const task = `${context.projectName ?? ""}:${context.targetName ?? ""}`;
  const folder = dirname(workspaceManifest);
  throw new TaskError(
    [
      `${task}: this task does not depend on the lockfile task of its Cargo workspace, ${folder === "." ? "at the repository root" : `in ${folder}`}, so its cache key holds no digest of the crate's locked dependencies, and Nx could restore its result after Cargo.lock has changed. The task does not run, so that Nx stores no result for it.`,
      `Make sure that the workspace's folder is an Nx project with the plugin's lockfile target, and that no configuration replaces the dependsOn of ${task}: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry. A run with --exclude-task-dependencies runs the task without the lockfile task, and Nx never restores what it stores then.`,
    ].join("\n"),
  );
}

// @mara implements REQ-STABLE-FEATURES
// @mara implements REQ-DIAGNOSTICS
export function checkHakariDependency(context: ExecutorContext, workspaceManifest: string): void {
  const graphTask = graphTaskOf(context);
  if (graphTask === undefined) return;
  if (workspaceDependency(context, graphTask, workspaceManifest, "hakari-check") !== undefined) {
    return;
  }
  const task = `${context.projectName ?? ""}:${context.targetName ?? ""}`;
  const folder = dirname(workspaceManifest);
  throw new TaskError(
    [
      `${task}: this task does not depend on the hakari-check task of its Cargo workspace, ${folder === "." ? "at the repository root" : `in ${folder}`}, which uses the feature strategy hakari. Its cache key holds the hack crate's manifest in place of the other members' manifests, which stands for them only while the hack crate is current, so without the check Nx could restore or store a result that depends on what else runs. The task does not run, so that Nx stores no result for it.`,
      `Make sure that no configuration replaces the dependsOn of ${task}: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry, and keep the plugin's entries with "...". A run with --exclude-task-dependencies runs the task without hakari-check, and Nx never restores what it stores then.`,
    ].join("\n"),
  );
}

// @mara implements ADR-TEST-AFTER-BUILD
export function checkBuildOrder(
  task: string,
  context: ExecutorContext,
  roots: readonly string[],
): void {
  const graphTask = graphTaskOf(context);
  const graph = context.taskGraph;
  if (graphTask === undefined || graph === undefined) return;
  const projects = context.projectsConfigurations?.projects ?? {};
  const waited = new Set(roots);
  const unordered = Object.values(graph.tasks ?? {}).filter(({ id, target }) => {
    const project = projects[target.project];
    return (
      project !== undefined &&
      waited.has(project.root) &&
      targetMetadata(project.targets?.[target.target]?.metadata?.[targetCargoMetadataKey])
        ?.target === "build" &&
      !finishesBefore(graph, id, graphTask.id) &&
      !finishesBefore(graph, graphTask.id, id)
    );
  });
  if (unordered.length === 0) return;
  const builds = unordered
    .map(({ id }) => id)
    .sort()
    .join(" and ");
  const ownOnly = unordered.every(({ target }) => target.project === context.projectName);
  const why = ownOnly
    ? `cargo test replaces the executables that ${builds} declares as its outputs, because the crate has a binary and an integration test or a bench that cargo test builds`
    : `the cargo test of this task, which builds the whole workspace under workspace-build, replaces the executables that ${builds} ${unordered.length === 1 ? "declares as its outputs, because that crate has" : "declare as their outputs, because those crates have"} a binary and an integration test or a bench that cargo test builds`;
  throw new TaskError(
    [
      `${task}: ${why}, and this run holds ${builds} without the dependency of ${task} on ${unordered.length === 1 ? "it" : "them"} that @convesoft/nx-rust infers. Nx could run the two at the same time, store this task's executables under the key of ${builds}, or let the tests run the executables of ${builds} and store their result. The task does not run, so that Nx stores no result for it.`,
      `Make sure that no configuration replaces the dependsOn of ${task}: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry, and keep the plugin's entries with "...", as in "dependsOn": ["...", "^codegen"]. A dependency on a continuous task orders the two only where that task, or a task it depends on, depends on ${builds} itself.`,
    ].join("\n"),
  );
}

// `earlier` finishes before `later` starts only when a path from `later` reaches `earlier`
// whose final edge into `earlier` is an ordinary (non-continuous) dependency.
function finishesBefore(
  graph: {
    dependencies?: Record<string, unknown[]>;
    continuousDependencies?: Record<string, unknown[]>;
  },
  earlier: string,
  later: string,
): boolean {
  const seen = new Set<string>();
  const queue = [later];
  while (queue.length > 0) {
    const id = queue.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const ordinary = dependencyIds(graph.dependencies?.[id]);
    if (ordinary.includes(earlier)) return true;
    queue.push(...ordinary, ...dependencyIds(graph.continuousDependencies?.[id]));
  }
  return false;
}

export function graphTaskOf(context: ExecutorContext): Task | undefined {
  const configuration = context.configurationName || undefined;
  return Object.values(context.taskGraph?.tasks ?? {}).find(
    ({ target }) =>
      target.project === context.projectName &&
      target.target === context.targetName &&
      (target.configuration || undefined) === configuration,
  );
}

// Mirrors Nx 24 `combineOptionsForExecutor` (`utils/params.js`) before invocation overrides.
export function configuredOptions(context: ExecutorContext): Record<string, unknown> {
  const configuration = context.configurationName;
  return {
    ...context.target?.options,
    ...(configuration ? context.target?.configurations?.[configuration] : undefined),
  };
}

// @mara implements REQ-INFERRED-TARGETS
export function lockedMode(option: boolean, variable: string | undefined): boolean {
  switch (variable) {
    case undefined:
    case "":
      return option;
    case "true":
      return true;
    case "false":
      return false;
  }
  throw new TaskError(
    `NX_RUST_LOCKED is ${JSON.stringify(variable)}, but it has to be true or false. Unset it to use the "locked" option of the @convesoft/nx-rust entry in nx.json.`,
  );
}

export function namesTriple(options: CargoTargetOptions): boolean {
  return typeof options.targetTriple === "string" && options.targetTriple !== "";
}

// Fails cached `build`/`doc` when current config/env picks triples that differ from cached outputs.
// @mara implements REQ-CACHE-OUTPUTS
export function checkPickedTriples(
  task: string,
  metadata: TargetCargoMetadata,
  cwd: string,
  root: string,
  env: NodeJS.ProcessEnv,
): void {
  const now = pickedTriples(cwd, env);
  const named: PickedTriples =
    metadata.triples === undefined
      ? { kind: "none" }
      : { kind: "triples", triples: metadata.triples, files: [], fromEnv: false };
  if (samePick(now, named)) return;
  const end = "The task does not run, so that Nx stores no result for it.";
  const configured = configuredTriples(cwd, env);
  if (pickText(configured) !== (metadata.configuredPick ?? "none")) {
    const source =
      configured.kind === "none"
        ? "no file sets build.target any more"
        : `${tripleSource(configured, root)} now ${configured.kind === "unnamed" ? `picks ${JSON.stringify(configured.value)}` : `picks ${describeTriples(configured)}`}`;
    throw new TaskError(
      [
        `${task}: Cargo's configuration has changed since Nx created the project graph: ${source}, while the outputs of the cached ${metadata.target} name ${describeFolders(named)}.`,
        `Nx does not watch a configuration file outside the repository, such as the Cargo home's, so the graph that the Nx daemon keeps is out of date. Run \`nx reset\`, or stop the daemon with \`nx daemon --stop\`, and run the task again. ${end}`,
      ].join("\n"),
    );
  }
  if (now.kind === "unnamed") {
    throw new TaskError(
      `${task}: ${unnamedTripleProblem(now, root)}, and this run of the cached ${metadata.target} names no triple in the targetTriple option. Give the triple as the targetTriple option instead. ${end}`,
    );
  }
  const source = now.kind === "none" ? "" : `, as ${tripleSource(now, root)} picks`;
  const option =
    now.kind === "triples" && now.triples.length === 1 ? `, --targetTriple=${now.triples[0]}` : "";
  throw new TaskError(
    [
      `${task}: cargo builds this run of the cached ${metadata.target} for ${describeTriples(now)}${source}, but its outputs name ${describeFolders(named)}, as Cargo's configuration and the environment picked them when Nx created the graph.`,
      `A CARGO_BUILD_TARGET that only a dotenv file of the task sets, such as a .env file in the crate's folder, is unknown when Nx creates the graph. Set it in the environment of the nx command or in the repository's root .env file, or give the triple as the targetTriple option${option}. ${end}`,
    ].join("\n"),
  );
}

export function checkOptionTriple(
  task: string,
  target: InferredTargetName,
  triple: string,
  context: ExecutorContext,
  env: NodeJS.ProcessEnv,
): void {
  const reason = optionTripleReason(triple);
  if (reason === undefined) return;
  const cause = `${task}: the targetTriple option of this run of the cached ${target} is ${JSON.stringify(triple)}, and @convesoft/nx-rust cannot name the folder that cargo writes to for this value: ${reason}. The task does not run, so that Nx stores no result for it.`;
  if (triple === "host-tuple") {
    const project = context.projectsConfigurations?.projects?.[context.projectName ?? ""];
    const workspaceManifest =
      project === undefined ? undefined : cargoMetadataOf(project)?.workspaceManifest;
    const host = hostTriple(
      join(context.root, workspaceManifest === undefined ? "." : dirname(workspaceManifest)),
      env,
    );
    throw new TaskError(
      host === undefined
        ? `${cause} Pass the host's triple itself in place of host-tuple, the value that \`rustc -vV\` prints after "host:".`
        : `${cause} Pass the host's triple itself in place of host-tuple: --targetTriple=${host}.`,
    );
  }
  const table =
    target === "doc"
      ? "[workspace.metadata.nx.project.targets.doc] of the workspace's Cargo.toml"
      : "[package.metadata.nx.targets.build] of the crate's Cargo.toml";
  throw new TaskError(
    `${cause} Build with a built-in triple, or run the target uncached: set cache = false in ${table}, or in the target's configuration in a project.json.`,
  );
}

// A cache hit replays warnings printed by the original run; configuration warnings stay out of the key.
export function projectWarnings(context: ExecutorContext, options?: CargoTargetOptions): string[] {
  const project = context.projectsConfigurations?.projects?.[context.projectName ?? ""];
  const cargo = project === undefined ? undefined : cargoMetadataOf(project);
  const inferred = targetMetadata(
    project?.targets?.[context.targetName ?? ""]?.metadata?.[targetCargoMetadataKey],
  )?.target;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const warnings: unknown[] = [
    ...list(cargo?.warnings),
    ...list(cargo?.configurationWarnings),
    ...(inferred === "lint" ? list(cargo?.lintWarnings) : []),
    ...(inferred === "lint" && options?.allTargets === true
      ? list(cargo?.allTargetsLintWarnings)
      : []),
    ...(inferred === "fmt-check" || inferred === "fmt" ? list(cargo?.formattingWarnings) : []),
  ];
  return [
    ...new Set([
      ...warnings.filter((w): w is string => typeof w === "string"),
      ...list(cargo?.targetWarnings).flatMap((entry) => {
        const { target, warning } = (entry ?? {}) as { target?: unknown; warning?: unknown };
        return target === context.targetName && typeof warning === "string" ? [warning] : [];
      }),
    ]),
  ];
}

const stringMetadataKeys = [
  "uncached",
  "tripleProblem",
  "configuredPick",
  "artifactDirectory",
  "napiAddon",
  "napiHost",
  "napiHeaderFile",
  "sharedLibrary",
  "junitReport",
] as const;

export function targetMetadata(value: unknown): TargetCargoMetadata | undefined {
  if (!isRecord(value) || !(inferredTargetNames as readonly unknown[]).includes(value.target)) {
    return undefined;
  }
  const result: TargetCargoMetadata = {
    target: value.target as InferredTargetName,
    locked: value.locked === true,
  };
  for (const key of stringMetadataKeys) {
    if (typeof value[key] === "string") result[key] = value[key];
  }
  if (isStringList(value.triples)) result.triples = value.triples;
  if (
    isRecord(value.directoryVariables) &&
    Object.values(value.directoryVariables).every((entry) => typeof entry === "string")
  ) {
    result.directoryVariables = value.directoryVariables as Record<string, string>;
  }
  if (isPackageList(value.members)) result.members = value.members;
  if (isPackageList(value.digests)) result.digests = value.digests;
  if (value.everyDigest === true) result.everyDigest = true;
  if (isRecordSource(value.records)) result.records = value.records;
  if (value.waitsForBuild === true) result.waitsForBuild = true;
  if (isStringList(value.waitsForBuilds)) result.waitsForBuilds = value.waitsForBuilds;
  if (value.testRunner === "nextest") result.testRunner = "nextest";
  if (value.affectedTests === true) result.affectedTests = true;
  return result;
}

function isRecordSource(value: unknown): value is BuildRecordSource {
  if (!isRecord(value)) return false;
  const { library, binaries, features, optionalDependencies, shared } = value;
  return (
    (library === undefined ||
      (isRecord(library) &&
        typeof library.name === "string" &&
        typeof library.procMacro === "boolean" &&
        (library.crateTypes === undefined || isStringList(library.crateTypes)))) &&
    Array.isArray(binaries) &&
    binaries.every(
      (b) => isRecord(b) && typeof b.name === "string" && isStringList(b.requiredFeatures),
    ) &&
    isRecord(features) &&
    Object.values(features).every(isStringList) &&
    (optionalDependencies === undefined || isStringList(optionalDependencies)) &&
    isStringList(shared)
  );
}

function isPackageList(value: unknown): value is PackageVersion[] {
  return (
    Array.isArray(value) &&
    value.every((e) => isRecord(e) && typeof e.name === "string" && typeof e.version === "string")
  );
}
