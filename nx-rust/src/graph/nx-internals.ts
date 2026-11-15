import type { TargetConfiguration } from "@nx/devkit";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The parts of Nx's internal modules that graph creation uses. */
export interface NxGraphInternals {
  /**
   * Nx's rule for laying one configuration of a target over another, as it
   * lays a `project.json` over a plugin's target (`EVD-NX-24-OPTION-SEMANTICS`).
   * With `deferSpreadsWithoutBase` false, a `"..."` without a base value
   * stands for nothing.
   */
  mergeTargetConfigurations(
    target: TargetConfiguration,
    baseTarget: TargetConfiguration | undefined,
    projectConfigSourceMap: undefined,
    sourceInformation: undefined,
    targetIdentifier: undefined,
    deferSpreadsWithoutBase: boolean,
  ): TargetConfiguration;
  /**
   * The files of `files` that an entry with `include` and `exclude`
   * receives: Nx's last step in choosing an entry's files.
   */
  findMatchingConfigFiles(
    files: readonly string[],
    include: readonly string[] | undefined,
    exclude: readonly string[] | undefined,
  ): string[];
  /**
   * The files that Nx chooses for an entry before {@link findMatchingConfigFiles}:
   * those of Nx's workspace context that the entry's `createNodes` pattern
   * matches, where Nx globs a narrow `include` natively first
   * (`EVD-NX-24-ENTRY-CONTEXT`). Nx's own `globPluginFiles`, called through
   * `retrieveProjectConfigurationPaths` of
   * `nx/src/project-graph/utils/retrieve-workspace-files` with the entry
   * alone, relative to the repository root. That module is loaded on the
   * first call.
   */
  pluginFiles(
    workspaceRoot: string,
    pattern: string,
    include: readonly string[] | undefined,
    exclude: readonly string[] | undefined,
  ): Promise<string[]>;
}

const parts = ["mergeTargetConfigurations", "findMatchingConfigFiles"] as const;

const pluginFilesPath = "nx/src/project-graph/utils/retrieve-workspace-files";
const pluginFilesPart = "retrieveProjectConfigurationPaths";

const loaded = new Map<string, NxGraphInternals>();

/**
 * The internal parts of the Nx installed in the repository that graph
 * creation uses, from the same module that Nx itself loaded. They are no
 * public API and can change between majors (`RISK-UPSTREAM-CHANGES`), so
 * each part is checked to be a function, and each result to have the shape
 * that the plugin reads, as `init`'s graph check does: a changed part fails
 * graph creation with a message that names it, instead of giving a wrong
 * graph.
 *
 * @throws {Error} When the module cannot be loaded or lacks a part, naming
 *   it; the returned functions throw such an error for a result of another shape.
 */
export function nxGraphInternals(workspaceRoot: string): NxGraphInternals {
  const cached = loaded.get(workspaceRoot);
  if (cached !== undefined) {
    return cached;
  }
  const path = "nx/src/devkit-internals";
  let module: Record<string, unknown>;
  try {
    module = require(resolveFromRepository(path, workspaceRoot));
  } catch (error) {
    throw unsupported(`${path} could not be loaded (${reason(error)})`);
  }
  for (const part of parts) {
    if (typeof module?.[part] !== "function") {
      throw unsupported(`${part} from ${path} is not a function`);
    }
  }
  const nx = module as unknown as NxGraphInternals;
  const internals: NxGraphInternals = {
    mergeTargetConfigurations: (...args) =>
      checked(
        nx.mergeTargetConfigurations(...args),
        "mergeTargetConfigurations",
        "no target configuration",
        isTable,
      ),
    findMatchingConfigFiles: (...args) =>
      checked(
        nx.findMatchingConfigFiles(...args),
        "findMatchingConfigFiles",
        "no list of file paths",
        isPathList,
      ),
    pluginFiles: async (root, pattern, include, exclude) => {
      let retrieve: unknown;
      try {
        retrieve = require(resolveFromRepository(pluginFilesPath, workspaceRoot))[pluginFilesPart];
      } catch (error) {
        throw unsupported(`${pluginFilesPath} could not be loaded (${reason(error)})`);
      }
      if (typeof retrieve !== "function") {
        throw unsupported(`${pluginFilesPart} from ${pluginFilesPath} is not a function`);
      }
      // The parts of a loaded plugin entry that Nx's globPluginFiles reads.
      const entry = { createNodes: [pattern], include, exclude };
      return checked(
        (await (retrieve as (root: string, plugins: object[]) => Promise<unknown>)(root, [
          entry,
        ])) as string[],
        pluginFilesPart,
        "no list of file paths",
        isPathList,
        pluginFilesPath,
      );
    },
  };
  loaded.set(workspaceRoot, internals);
  return internals;
}

/**
 * Whether Nx leaves a directory out of the files it reads, by the rules that
 * Nx itself gives for its file walker (`createGitIgnoreChecker` of
 * `nx/src/devkit-internals`, the same in every Nx 24 release): its fixed
 * folders, such as `node_modules` and `.nx/cache`, and the `.gitignore` and
 * `.nxignore` files from the repository root down to the directory, read
 * from disk now. Ask a new function after an ignore file changes.
 *
 * Unlike {@link nxGraphInternals}, it fails nothing: where the installed Nx
 * lacks that part, it returns `undefined`, and a caller that only warns can
 * say nothing instead.
 *
 * @returns A function of a directory's path relative to the repository
 *   root, with `/` separators, that is `false` only where Nx answers that it
 *   reads the directory; `undefined` where the installed Nx cannot tell.
 */
export function nxIgnoreRules(workspaceRoot: string): ((directory: string) => boolean) | undefined {
  let module: Record<string, unknown> | undefined;
  try {
    module = require(resolveFromRepository("nx/src/devkit-internals", workspaceRoot));
  } catch {
    return undefined;
  }
  const create = module?.createGitIgnoreChecker;
  if (typeof create !== "function") {
    return undefined;
  }
  // The only part of a generator's file tree that the checker reads.
  const tree = {
    read(path: string): string | null {
      try {
        return readFileSync(join(workspaceRoot, path), "utf8");
      } catch {
        return null;
      }
    },
  };
  const checker = create(tree) as { isIgnoredDirectory?: unknown } | null | undefined;
  const isIgnoredDirectory = checker?.isIgnoredDirectory;
  if (typeof isIgnoredDirectory !== "function") {
    return undefined;
  }
  return (directory) => isIgnoredDirectory.call(checker, directory) !== false;
}

/** A project as Nx's native hash planner reads it (`Project` of `nx/src/native`). */
export interface PlannedProject {
  root: string;
  namedInputs?: Record<string, unknown[]>;
  tags?: string[];
  targets: Record<string, { executor?: string; inputs?: unknown[]; outputs?: string[] }>;
}

/** A project graph as Nx's native hash planner reads it (`ProjectGraph` of `nx/src/native`). */
export interface PlannedGraph {
  nodes: Record<string, PlannedProject>;
  /** For every node, the names of the projects that it depends on. */
  dependencies: Record<string, string[]>;
  externalNodes: Record<
    string,
    { type?: string; packageName?: string; version: string; hash?: string }
  >;
}

/** A task graph as Nx builds it and its hash planner reads it. */
export interface PlannedTaskGraph {
  roots: string[];
  tasks: Record<string, { id: string; target: { project: string; target: string } }>;
  dependencies: Record<string, { id: string }[]>;
  continuousDependencies: Record<string, { id: string }[]>;
}

/** A project graph as Nx's task graph creation reads it. */
export interface TaskGraphSource {
  nodes: Record<string, { name: string; type: string; data: object }>;
  dependencies: Record<string, { source: string; target: string; type: string }[]>;
  externalNodes: Record<string, unknown>;
}

/** The parts of Nx's hash planning that the target-default guard runs (`DES-TARGET-DEFAULT-GUARD`). */
export interface NxHashPlanning {
  /**
   * What Nx's native `HashPlanner` plans for the tasks `taskIds` of
   * `taskGraph`, by task: each instruction as the string that its
   * `getPlans` gives, such as `api:rust/crates/api/**\/*` or `env:RUSTFLAGS`.
   * Nx hashes a task by the same plan (`NativeTaskHasherImpl` in
   * `nx/src/hasher/native-task-hasher-impl.js`).
   */
  plans(
    nxJson: { namedInputs?: unknown },
    graph: PlannedGraph,
    taskGraph: PlannedTaskGraph,
    taskIds: string[],
  ): Record<string, string[]>;
  /** For each of `paths`, whether `globs` match it, with the glob engine of Nx's task hasher. */
  matchGlobPaths(globs: string[], paths: string[]): boolean[];
  /** Nx's task graph of `targets` of `projects` in `graph`, as `nx run-many` builds it. */
  createTaskGraph(graph: TaskGraphSource, projects: string[], targets: string[]): PlannedTaskGraph;
}

const nativePath = "nx/src/native";
const taskGraphPath = "nx/src/tasks-runner/create-task-graph";

const planning = new Map<string, NxHashPlanning>();

/**
 * The parts of the Nx installed in the repository with which the plugin
 * asks what Nx hashes for a task: the native `HashPlanner`, with
 * `transferProjectGraph`, which hands it a project graph, and
 * `matchGlobPaths` from `nx/src/native`, and `createTaskGraph` from
 * `nx/src/tasks-runner/create-task-graph`. They are no public API and can
 * change between releases (`RISK-UPSTREAM-CHANGES`), so each part is checked
 * to be a function, and each result to have the shape that the plugin reads:
 * a changed part fails graph creation with a message that names it, instead
 * of a guard that judges by another plan than Nx's.
 *
 * @param load Loads a module by its resolved path; replaced in tests.
 * @throws {Error} When a module cannot be loaded or lacks a part, naming it
 *   and the installed Nx version; the returned functions throw such an
 *   error for a result of another shape.
 */
export function nxHashPlanning(
  workspaceRoot: string,
  load: (path: string) => unknown = require,
): NxHashPlanning {
  const cached = load === require ? planning.get(workspaceRoot) : undefined;
  if (cached !== undefined) {
    return cached;
  }
  const fail = (detail: string): never => {
    throw unsupportedPlanning(detail, nxVersionIn(workspaceRoot, load));
  };
  const module = (path: string): Record<string, unknown> => {
    let loaded: unknown;
    try {
      loaded = load(resolveFromRepository(path, workspaceRoot));
    } catch (error) {
      fail(`${path} could not be loaded (${reason(error)})`);
    }
    return typeof loaded === "object" && loaded !== null ? (loaded as Record<string, unknown>) : {};
  };
  const native = module(nativePath);
  for (const part of ["HashPlanner", "transferProjectGraph", "matchGlobPaths"]) {
    if (typeof native[part] !== "function") {
      fail(`${part} from ${nativePath} is not a function`);
    }
  }
  const createTaskGraph = module(taskGraphPath).createTaskGraph;
  if (typeof createTaskGraph !== "function") {
    fail(`createTaskGraph from ${taskGraphPath} is not a function`);
  }
  const Planner = native.HashPlanner as new (
    nxJson: object,
    graph: unknown,
  ) => { getPlans?: (ids: string[], taskGraph: object) => unknown };
  const transfer = native.transferProjectGraph as (graph: PlannedGraph) => unknown;
  const match = native.matchGlobPaths as (globs: string[], paths: string[]) => unknown;
  const result: NxHashPlanning = {
    plans(nxJson, graph, taskGraph, taskIds) {
      const planner = new Planner(nxJson, transfer(graph));
      if (typeof planner.getPlans !== "function") {
        fail(`getPlans of HashPlanner from ${nativePath} is not a function`);
      }
      const plans = (planner.getPlans as (ids: string[], taskGraph: object) => unknown)(
        taskIds,
        taskGraph,
      );
      const valid =
        typeof plans === "object" &&
        plans !== null &&
        taskIds.every((id) => isPathList((plans as Record<string, unknown>)[id]));
      if (!valid) {
        fail(`the result of getPlans of HashPlanner from ${nativePath} is no plan for each task`);
      }
      return plans as Record<string, string[]>;
    },
    matchGlobPaths(globs, paths) {
      const matches = match(globs, paths);
      if (
        !Array.isArray(matches) ||
        matches.length !== paths.length ||
        !matches.every((value) => typeof value === "boolean")
      ) {
        fail(`the result of matchGlobPaths from ${nativePath} is no answer for each path`);
      }
      return matches as boolean[];
    },
    createTaskGraph(graph, projects, targets) {
      const taskGraph = (createTaskGraph as (...args: unknown[]) => unknown)(
        graph,
        {},
        projects,
        targets,
        undefined,
        {},
      ) as Partial<PlannedTaskGraph> | null;
      if (
        typeof taskGraph?.tasks !== "object" ||
        taskGraph.tasks === null ||
        typeof taskGraph.dependencies !== "object" ||
        taskGraph.dependencies === null
      ) {
        fail(`the result of createTaskGraph from ${taskGraphPath} is no task graph`);
      }
      return taskGraph as PlannedTaskGraph;
    },
  };
  if (load === require) {
    planning.set(workspaceRoot, result);
  }
  return result;
}

function unsupportedPlanning(detail: string, version: string | undefined): Error {
  return new Error(
    [
      `nx-rust cannot compare what Nx hashes for Rust targets with ${version === undefined ? "the installed Nx" : `the installed Nx ${version}`}: ${detail}.`,
      "Where another layer changes the inputs of a target that nx-rust infers, nx-rust asks Nx's hash planner, which is not public API, whether the target's cache key still covers what nx-rust declares, and the installed Nx does not have it in the form it expects. This version of @convesoft/nx-rust supports Nx 24.",
      "Use a supported Nx version, or a version of @convesoft/nx-rust that supports the installed one.",
    ].join("\n"),
  );
}

function nxVersionIn(workspaceRoot: string, load: (path: string) => unknown): string | undefined {
  try {
    const manifest = load(resolveFromRepository("nx/package.json", workspaceRoot)) as {
      version?: unknown;
    } | null;
    return typeof manifest?.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

// The result, or an error that names the part and what its result lacks.
function checked<T>(
  result: T,
  part: string,
  lacking: string,
  isExpected: (value: unknown) => boolean,
  path = "nx/src/devkit-internals",
): T {
  if (!isExpected(result)) {
    throw unsupported(`the result of ${part} from ${path} is ${lacking}`);
  }
  return result;
}

function isTable(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPathList(value: unknown): boolean {
  return Array.isArray(value) && value.every((path) => typeof path === "string");
}

// Where Nx resolves from the repository, as the version check does; otherwise
// from the plugin.
function resolveFromRepository(path: string, workspaceRoot: string): string {
  try {
    return require.resolve(path, {
      paths: [join(workspaceRoot, ".nx", "installation"), workspaceRoot],
    });
  } catch {
    return require.resolve(path);
  }
}

function unsupported(detail: string): Error {
  return new Error(
    [
      `nx-rust cannot create the project graph with the installed Nx: ${detail}.`,
      "It reads the settings of the nx metadata tables in Cargo.toml and of its entries in nx.json through parts of Nx that are not public API, and the installed Nx does not have them in the form it expects.",
      "Use an Nx version that @convesoft/nx-rust supports, or a version of @convesoft/nx-rust that supports the installed Nx.",
    ].join("\n"),
  );
}

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0];
}
