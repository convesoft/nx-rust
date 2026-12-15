import type {
  CreateDependenciesContext,
  NxJsonConfiguration,
  PluginConfiguration,
  ProjectConfiguration,
  ProjectGraph,
  ProjectGraphProjectNode,
  TargetConfiguration,
  Task,
} from "@nx/devkit";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { errorCode, isRecord, messageOf } from "../common";

export type ModuleLoader = (resolvedPath: string) => unknown;

export interface BridgeLoadOptions {
  load?: ModuleLoader;
}

export type NxBridgeFailure =
  | { kind: "load"; module: string; reason: string; fullReason: string }
  | {
      kind: "export";
      module: string;
      exportName: string;
      expected: "function" | "constructor" | "createNodes";
    };

/** Thrown when a private `nx/src/*` module or dependency fails to load or fails shape validation. */
export class NxBridgeError extends Error {
  constructor(readonly failure: NxBridgeFailure) {
    super(describeFailure(failure));
    this.name = "NxBridgeError";
  }
}

/** Nx 24's `getNxRequirePaths` for packages supplied by the workspace. */
export function nxRequirePaths(workspaceRoot: string): string[] {
  return [join(workspaceRoot, ".nx", "installation"), workspaceRoot];
}

/**
 * Resolves `specifier` using Nx's order (`.nx/installation`, then `workspaceRoot`, then fallback).
 * Non-`MODULE_NOT_FOUND` errors are never masked, and a missing `nx/*` subpath does not fall back
 * to the plugin's peer dependency when `nx` itself is installed in the repository.
 */
// @mara implements REQ-COMPATIBILITY
export function resolveFromRepository(specifier: string, workspaceRoot?: string): string {
  if (workspaceRoot === undefined) {
    return require.resolve(specifier);
  }
  const paths = nxRequirePaths(workspaceRoot);
  try {
    return require.resolve(specifier, { paths });
  } catch (error) {
    if (errorCode(error) !== "MODULE_NOT_FOUND") {
      throw error;
    }
    if (specifier !== "nx/package.json" && specifier.startsWith("nx/")) {
      try {
        require.resolve("nx/package.json", { paths });
        throw error;
      } catch (nxError) {
        if (nxError === error || errorCode(nxError) !== "MODULE_NOT_FOUND") {
          throw nxError;
        }
      }
    }
    return require.resolve(specifier);
  }
}

export function readNxPackageVersion(
  workspaceRoot: string,
  load: ModuleLoader = require,
): string | undefined {
  try {
    const manifest = load(resolveFromRepository("nx/package.json", workspaceRoot));
    const version = isRecord(manifest) ? manifest.version : undefined;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

export type NxYargsParser = (
  args: string[],
  options: { boolean?: string[]; configuration: Record<string, boolean> },
) => Record<string, unknown> & { _: unknown[] };

const yargsParsers = new Map<string, NxYargsParser>();

export function loadNxYargsParser(workspaceRoot?: string): NxYargsParser {
  let packageJson: string;
  try {
    packageJson = resolveFromRepository("nx/package.json", workspaceRoot);
  } catch (error) {
    throw loadFailure("nx/package.json", error);
  }
  const cached = yargsParsers.get(packageJson);
  if (cached !== undefined) {
    return cached;
  }
  let loaded: unknown;
  try {
    loaded = createRequire(packageJson)("yargs-parser");
  } catch (error) {
    throw loadFailure("yargs-parser", error);
  }
  if (typeof loaded !== "function") {
    throw new NxBridgeError({
      kind: "export",
      module: "yargs-parser",
      exportName: "default",
      expected: "function",
    });
  }
  const parser = loaded as NxYargsParser;
  yargsParsers.set(packageJson, parser);
  return parser;
}

export function loadNxDependency(nxModulePath: string, name: string): Record<string, unknown> {
  try {
    const loaded: unknown = require(require.resolve(name, { paths: [dirname(nxModulePath)] }));
    return isRecord(loaded) ? loaded : {};
  } catch (error) {
    throw loadFailure(name, error);
  }
}

// Private `nx/src/*` module contracts and loaders.

export interface NxRootMapProject {
  root: string;
  name?: string;
  tags?: string[];
  namedInputs?: Record<string, unknown[]>;
  targets?: Record<string, TargetConfiguration>;
}

export type NxSourceMaps = Record<string, Record<string, [string | null, string]>>;

export interface NxNormalisedDependency {
  target?: string;
  projects?: string[];
  dependencies?: boolean;
}

export interface NxDependencyGraph {
  nodes: Record<string, { name: string; type: string; data: ProjectConfiguration }>;
}

export interface NxLoadedPlugin {
  createNodes?: unknown;
  createDependencies?(context: CreateDependenciesContext): Promise<unknown>;
}

export interface NxDevkitInternals {
  mergeTargetConfigurations(
    target: TargetConfiguration,
    baseTarget: TargetConfiguration | undefined,
    projectConfigSourceMap: undefined,
    sourceInformation: undefined,
    targetIdentifier: undefined,
    deferSpreadsWithoutBase: boolean,
  ): TargetConfiguration;
  findMatchingConfigFiles(
    files: readonly string[],
    include: readonly string[] | undefined,
    exclude: readonly string[] | undefined,
  ): string[];
  createGitIgnoreChecker(tree: { read(path: string): string | null }): unknown;
  LoadedNxPlugin: new (plugin: object, entry: PluginConfiguration, index: number) => NxLoadedPlugin;
  retrieveProjectConfigurations(
    plugins: { specifiedPlugins: unknown[]; defaultPlugins: unknown[] },
    workspaceRoot: string,
    nxJson: NxJsonConfiguration,
  ): Promise<unknown>;
  isProjectConfigurationsError(
    error: unknown,
  ): error is { errors?: unknown; message?: unknown; partialProjectConfigurationsResult?: unknown };
  ProcessDependenciesError: new (pluginName: string, options: { cause: unknown }) => Error;
  createTargetDefaultsResults(
    specifiedPluginRootMap: Record<string, NxRootMapProject>,
    defaultPluginRootMap: Record<string, NxRootMapProject>,
    nxJson: { targetDefaults?: unknown },
    specifiedSourceMaps: NxSourceMaps,
  ): [string, string, { projects?: Record<string, NxRootMapProject> }][];
  findMatchingTargetNames(pattern: string, names: string[]): string[];
  expandDependencyConfigSyntaxSugar(
    entry: unknown,
    graph: NxDependencyGraph,
    project: string,
  ): unknown;
  normalizeDependencyConfigProjects(
    entry: unknown,
    project: string,
    graph: NxDependencyGraph,
  ): NxNormalisedDependency;
}

export function loadDevkitInternals<
  K extends keyof NxDevkitInternals,
  O extends keyof NxDevkitInternals = never,
>(
  workspaceRoot: string,
  required: readonly K[],
  options?: BridgeLoadOptions & { optional?: readonly O[] },
): Pick<NxDevkitInternals, K> & Partial<Pick<NxDevkitInternals, O>> {
  return loadExports<NxDevkitInternals, K, O>("nx/src/devkit-internals", workspaceRoot, required, {
    ...options,
    constructors: ["LoadedNxPlugin"],
  });
}

// Avoids importing @nx/devkit at module-load time in preTasksExecution.
export function loadReadCachedProjectGraph(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): () => ProjectGraph {
  return loadExport(
    "nx/src/project-graph/project-graph",
    workspaceRoot,
    "readCachedProjectGraph",
    options,
  );
}

export function loadGetPlugins(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): { getPluginsSeparated(nxJson: NxJsonConfiguration, root: string): Promise<unknown> } {
  return {
    getPluginsSeparated: loadExport(
      "nx/src/project-graph/plugins/get-plugins",
      workspaceRoot,
      "getPluginsSeparated",
      options,
    ),
  };
}

export interface NxRetrieveWorkspaceFiles {
  retrieveWorkspaceFiles(
    workspaceRoot: string,
    projectRootMap: Record<string, string>,
  ): Promise<unknown>;
  retrieveProjectConfigurationPaths(root: string, plugins: readonly object[]): Promise<unknown>;
}

export function loadRetrieveWorkspaceFiles<K extends keyof NxRetrieveWorkspaceFiles>(
  workspaceRoot: string,
  required: readonly K[],
  options?: BridgeLoadOptions,
): Pick<NxRetrieveWorkspaceFiles, K> {
  return loadExports<NxRetrieveWorkspaceFiles, K>(
    "nx/src/project-graph/utils/retrieve-workspace-files",
    workspaceRoot,
    required,
    options,
  );
}

export function loadProjectNodesManager(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): {
  mergeProjectConfigurationIntoRootMap(
    rootMap: Record<string, NxRootMapProject>,
    project: NxRootMapProject,
    sourceMaps: NxSourceMaps | undefined,
    sourceInformation: [string | null, string] | undefined,
    skipTargetNormalization: boolean | undefined,
    deferSpreadsWithoutBase: boolean,
  ): unknown;
} {
  return {
    mergeProjectConfigurationIntoRootMap: loadExport(
      "nx/src/project-graph/utils/project-configuration/project-nodes-manager",
      workspaceRoot,
      "mergeProjectConfigurationIntoRootMap",
      options,
    ),
  };
}

export type NxDefaultCreateNodes = (
  files: string[],
  options: unknown,
  context: { nxJsonConfiguration: object; workspaceRoot: string },
) => Promise<[string, { projects?: Record<string, NxRootMapProject> } | null][]>;

export function loadPackageJsonPlugin(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): { createNodes: NxDefaultCreateNodes } {
  const specifier = "nx/src/plugins/package-json";
  const { module } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  return { createNodes: requireCreateNodes(module.createNodes, specifier) };
}

export function loadProjectJsonPlugin(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): { createNodes: NxDefaultCreateNodes } {
  const specifier = "nx/src/plugins/project-json/build-nodes/project-json";
  const { module } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  const value = isRecord(module.ProjectJsonProjectsPlugin)
    ? module.ProjectJsonProjectsPlugin.createNodes
    : undefined;
  return { createNodes: requireCreateNodes(value, specifier) };
}

export interface NxWorkspaceContext {
  globWithWorkspaceContext(workspaceRoot: string, globs: string[]): Promise<string[]>;
  globWithWorkspaceContextSync(workspaceRoot: string, globs: string[]): unknown;
  resetWorkspaceContext(): void;
}

export function loadWorkspaceContext<K extends keyof NxWorkspaceContext>(
  workspaceRoot: string,
  required: readonly K[],
  options?: BridgeLoadOptions,
): Pick<NxWorkspaceContext, K> {
  return loadExports<NxWorkspaceContext, K>(
    "nx/src/utils/workspace-context",
    workspaceRoot,
    required,
    options,
  );
}

export type MatchGlobPaths = (globs: string[], paths: string[]) => boolean[];

export function loadNxNative(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): { matchGlobPaths: MatchGlobPaths } {
  return {
    matchGlobPaths: loadExport("nx/src/native", workspaceRoot, "matchGlobPaths", options),
  };
}

export function loadTargetOutputs(
  workspaceRoot: string,
): (
  target: Task["target"],
  overrides: Record<string, unknown>,
  node: ProjectGraphProjectNode,
) => string[] {
  return loadExport(
    "nx/src/tasks-runner/utils",
    workspaceRoot,
    "getOutputsForTargetAndConfiguration",
  );
}

export interface NxHashPlanInspector {
  inspectHashPlan(
    projects: string[],
    targets: string[],
    configuration: undefined,
    overrides: object,
    dependencies: object,
    excludeTaskDependencies: boolean,
  ): Record<string, string[]>;
  init(): Promise<void>;
  inspectTaskInputs(
    target: { project: string; target: string; configuration?: string },
    parsedArgs: Record<string, unknown>,
    extraTargetDependencies: Record<string, unknown>,
    excludeTaskDependencies: boolean,
  ): Record<string, { files?: unknown; environment?: unknown; runtime?: unknown }>;
}

export function loadHashPlanInspector(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): { HashPlanInspector: new (...args: unknown[]) => NxHashPlanInspector } {
  return {
    HashPlanInspector: loadExport(
      "nx/src/hasher/hash-plan-inspector",
      workspaceRoot,
      "HashPlanInspector",
      options,
    ),
  };
}

export interface NxTaskHasher {
  getInputs(
    task: { target: { project: string; target: string } },
    graph: ProjectGraph,
    nxJson: unknown,
  ): {
    selfInputs: unknown[];
    depsInputs: { input: string }[];
    depsFilesets: { fileset: string }[];
    projectInputs: unknown[];
  };
  getNamedInputs(nxJson: unknown, project: unknown): Record<string, unknown[]>;
  expandSingleProjectInputs(inputs: unknown[], namedInputs: Record<string, unknown[]>): unknown[];
  expandNamedInput(input: string, namedInputs: Record<string, unknown[]>): unknown[];
}

export function loadTaskHasher(workspaceRoot: string, options?: BridgeLoadOptions): NxTaskHasher {
  return loadExports<NxTaskHasher, keyof NxTaskHasher>(
    "nx/src/hasher/task-hasher",
    workspaceRoot,
    ["getInputs", "getNamedInputs", "expandSingleProjectInputs", "expandNamedInput"],
    options,
  );
}

export interface NxTaskEnv {
  getEnvVariablesForTask(
    task: Task,
    taskSpecificEnv: NodeJS.ProcessEnv,
    forceColor: string | undefined,
    skipNxCache: boolean,
    captureStderr: boolean,
    outputPath: string | null,
    streamOutput: boolean | null,
  ): unknown;
  getEnvFilesForTask(
    task: Pick<Task, "id" | "projectRoot"> & {
      target: { project: string; target: string; configuration?: string };
    },
    graph: ProjectGraph,
  ): unknown;
}

export function loadTaskEnv<K extends keyof NxTaskEnv>(
  workspaceRoot: string,
  required: readonly K[],
  options?: BridgeLoadOptions,
): Pick<NxTaskEnv, K> & { file: string } {
  const specifier = "nx/src/tasks-runner/task-env";
  const { module, file } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  return { ...pickExports<NxTaskEnv, K>(module, specifier, required), file };
}

export function loadCreateTaskGraph(
  workspaceRoot: string,
  options?: BridgeLoadOptions,
): {
  resolveConfiguration(
    this: { projectGraph: ProjectGraph },
    project: ProjectGraphProjectNode,
    target: string,
    configuration: string | undefined,
  ): unknown;
} {
  const specifier = "nx/src/tasks-runner/create-task-graph";
  const { module } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  const resolve = (
    module.ProcessTasks as { prototype?: { resolveConfiguration?: unknown } } | undefined
  )?.prototype?.resolveConfiguration;
  if (typeof resolve !== "function") {
    throw new NxBridgeError({
      kind: "export",
      module: specifier,
      exportName: "ProcessTasks.resolveConfiguration",
      expected: "function",
    });
  }
  return {
    resolveConfiguration: resolve as (
      this: { projectGraph: ProjectGraph },
      project: ProjectGraphProjectNode,
      target: string,
      configuration: string | undefined,
    ) => unknown,
  };
}

// Internal helpers.

function loadPrivateModule(
  specifier: string,
  workspaceRoot: string,
  load: ModuleLoader = require,
): { module: Record<string, unknown>; file: string } {
  try {
    const file = resolveFromRepository(specifier, workspaceRoot);
    const loaded = load(file);
    return { module: isRecord(loaded) ? loaded : {}, file };
  } catch (error) {
    throw loadFailure(specifier, error);
  }
}

function loadExport<T>(
  specifier: string,
  workspaceRoot: string,
  name: string,
  options?: BridgeLoadOptions,
): T {
  const { module } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  return requireExport(module, specifier, name, "function") as T;
}

function loadExports<
  T extends object,
  K extends keyof T & string,
  O extends keyof T & string = never,
>(
  specifier: string,
  workspaceRoot: string,
  required: readonly K[],
  options?: BridgeLoadOptions & { optional?: readonly O[]; constructors?: readonly string[] },
): Pick<T, K> & Partial<Pick<T, O>> {
  const { module } = loadPrivateModule(specifier, workspaceRoot, options?.load);
  return pickExports<T, K, O>(
    module,
    specifier,
    required,
    options?.optional,
    options?.constructors,
  );
}

function pickExports<
  T extends object,
  K extends keyof T & string,
  O extends keyof T & string = never,
>(
  module: Record<string, unknown>,
  specifier: string,
  required: readonly K[],
  optional?: readonly O[],
  constructors?: readonly string[],
): Pick<T, K> & Partial<Pick<T, O>> {
  const result: Record<string, unknown> = {};
  for (const name of required) {
    result[name] = requireExport(
      module,
      specifier,
      name,
      constructors?.includes(name) ? "constructor" : "function",
    );
  }
  for (const name of optional ?? []) {
    const expected = constructors?.includes(name) ? "constructor" : "function";
    if (matchesExport(module[name], expected)) {
      result[name] = module[name];
    }
  }
  return result as Pick<T, K> & Partial<Pick<T, O>>;
}

function matchesExport(value: unknown, expected: "function" | "constructor"): boolean {
  return (
    typeof value === "function" && (expected === "function" || typeof value.prototype === "object")
  );
}

function requireExport(
  module: Record<string, unknown>,
  specifier: string,
  name: string,
  expected: "function" | "constructor",
): unknown {
  const value = module[name];
  if (!matchesExport(value, expected)) {
    throw new NxBridgeError({ kind: "export", module: specifier, exportName: name, expected });
  }
  return value;
}

function requireCreateNodes(value: unknown, specifier: string): NxDefaultCreateNodes {
  if (!Array.isArray(value) || typeof value[1] !== "function") {
    throw new NxBridgeError({
      kind: "export",
      module: specifier,
      exportName: "createNodes",
      expected: "createNodes",
    });
  }
  return value[1] as NxDefaultCreateNodes;
}

function loadFailure(specifier: string, error: unknown): NxBridgeError {
  const fullReason = messageOf(error);
  return new NxBridgeError({
    kind: "load",
    module: specifier,
    reason: fullReason.split("\n")[0],
    fullReason,
  });
}

function describeFailure(failure: NxBridgeFailure): string {
  if (failure.kind === "load") {
    return `${failure.module} could not be loaded (${failure.reason})`;
  }
  switch (failure.expected) {
    case "constructor":
      return `${failure.exportName} from ${failure.module} is not a constructor`;
    case "createNodes":
      return `${failure.exportName} from ${failure.module} is not a pattern and a function`;
    case "function":
      return `${failure.exportName} from ${failure.module} is not a function`;
  }
}
