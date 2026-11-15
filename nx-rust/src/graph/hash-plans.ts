import type {
  NxHashPlanning,
  PlannedGraph,
  PlannedProject,
  PlannedTaskGraph,
  TaskGraphSource,
} from "./nx-internals";

/** A project as `createDependencies` receives it, as far as the plans read it. */
export interface MergedProject {
  root: string;
  namedInputs?: Record<string, unknown>;
  tags?: string[];
  targets?: Record<string, Record<string, unknown>>;
}

/** What {@link comparePlans} plans in. */
export interface PlanSetting {
  nxJson: { namedInputs?: unknown };
  /** The projects as Nx merged them, by name. */
  merged: Readonly<Record<string, MergedProject>>;
  /** By project name, the names of the projects that the plugin's edges make it depend on. */
  edges: Readonly<Record<string, readonly string[]>>;
  externalNodes: PlannedGraph["externalNodes"];
  files: PlanFiles;
  /**
   * By side, the projects that the side holds in place of the merged ones,
   * by name; the side `merged` holds none.
   */
  sides: Readonly<Record<string, ReadonlyMap<string, PlannedProject>>>;
}

/** One question to {@link comparePlans}: what the plan of `task` on one side leaves out of the plan on another. */
export interface PlanRequest {
  /** `<project>:<target>`, with the project's name in the merged graph. */
  task: string;
  /** The side whose plan Nx would hash by, such as `merged`. */
  hashed: string;
  /** The side whose plan it has to cover. */
  expected: string;
  /**
   * Whether the inputs that the task reads from its dependencies, its `^`
   * entries and those with `dependencies: true`, may mean something else on
   * the two sides, through those entries or the named inputs of the projects
   * that they read. Only then are the plans made with the dependencies.
   */
  dependenciesMayDiffer: boolean;
}

/** The answer to a {@link PlanRequest}. */
export type PlanAnswer =
  | { loss: PlanLoss }
  /** Nx's planner failed on a side, which it names, with its message. */
  | { failed: "hashed" | "expected"; message: string };

/**
 * Answers each request with what Nx's native planner plans for the task on
 * the two sides ({@link planLoss}).
 *
 * Each side is planned in a project graph of every merged project, with the
 * side's projects in place of the merged ones, and one task graph for every
 * side: Nx's task graph of the tasks asked about in the merged graph, with
 * the plugin's edges, so that the output files of dependency tasks that an
 * input reads count alike on every side and a changed `dependsOn` is judged
 * on its own. The plans are first made without the edges between projects,
 * which leaves out what a task reads from its dependencies and costs a small
 * part of a full plan; a task is planned again with the edges only where
 * those plans differ or where `dependenciesMayDiffer` says that what it reads
 * from its dependencies may.
 */
// @mara implements DES-TARGET-DEFAULT-GUARD
export function comparePlans(
  nx: NxHashPlanning,
  setting: PlanSetting,
  requests: readonly PlanRequest[],
): PlanAnswer[] {
  if (requests.length === 0) {
    return [];
  }
  const roots = Object.fromEntries(
    Object.entries(setting.merged).map(([name, project]) => [name, project.root]),
  );
  const tasks = [...new Set(requests.map(({ task }) => task))];
  const taskGraph = taskGraphOf(nx, setting, tasks);
  const lossBetween = planComparer(setting.files, roots, nx);
  const plans = new Map<string, Map<string, string[] | Error>>();
  const planned = (side: string, withEdges: boolean, ids: readonly string[]) => {
    const key = `${side}\0${withEdges}`;
    let known = plans.get(key);
    if (known === undefined) {
      known = new Map();
      plans.set(key, known);
    }
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length > 0) {
      const graph = plannedGraph(setting, side, withEdges, taskGraph);
      const nxJson = setting.nxJson;
      try {
        for (const [id, plan] of Object.entries(nx.plans(nxJson, graph, taskGraph, missing))) {
          known.set(id, plan);
        }
      } catch {
        // One task's error fails the batch: plan each alone to learn which.
        for (const id of missing) {
          try {
            known.set(id, nx.plans(nxJson, graph, taskGraph, [id])[id]);
          } catch (error) {
            known.set(id, error instanceof Error ? error : new Error(String(error)));
          }
        }
      }
    }
    return known;
  };
  // The tasks that each side is asked about, planned together.
  const asked = (subset?: ReadonlySet<string>) => {
    const bySide = new Map<string, Set<string>>();
    for (const { task, hashed, expected } of requests) {
      if (subset === undefined || subset.has(task)) {
        for (const side of [hashed, expected]) {
          bySide.set(side, (bySide.get(side) ?? new Set<string>()).add(task));
        }
      }
    }
    return new Map([...bySide].map(([side, ids]) => [side, [...ids]]));
  };
  let bySide = asked();
  const answer = (request: PlanRequest, withEdges: boolean): PlanAnswer => {
    const ids = (side: string) => bySide.get(side) ?? [request.task];
    const hashed = planned(request.hashed, withEdges, ids(request.hashed)).get(request.task);
    const expected = planned(request.expected, withEdges, ids(request.expected)).get(request.task);
    if (!Array.isArray(hashed)) {
      return { failed: "hashed", message: firstLine(hashed) };
    }
    if (!Array.isArray(expected)) {
      return { failed: "expected", message: firstLine(expected) };
    }
    return { loss: lossBetween(hashed, expected) };
  };
  const first = requests.map((request) => answer(request, false));
  const again = requests.flatMap((request, index) => {
    const found = first[index];
    return "loss" in found && isEmptyLoss(found.loss) && !request.dependenciesMayDiffer
      ? []
      : [request.task];
  });
  if (again.length === 0) {
    return first;
  }
  const full = new Set(again);
  bySide = asked(full);
  return requests.map((request, index) =>
    full.has(request.task) ? answer(request, true) : first[index],
  );
}

// Nx's task graph of `tasks` in the merged graph with the plugin's edges, or
// the tasks alone where Nx cannot build it, as for a dependsOn that names a
// target that does not exist: Nx then fails such a task itself.
function taskGraphOf(
  nx: NxHashPlanning,
  setting: PlanSetting,
  tasks: readonly string[],
): PlannedTaskGraph {
  const split = tasks.map((task) => {
    const colon = task.lastIndexOf(":");
    return { project: task.slice(0, colon), target: task.slice(colon + 1) };
  });
  const source: TaskGraphSource = {
    nodes: Object.fromEntries(
      Object.entries(setting.merged).map(([name, project]) => [
        name,
        {
          name,
          type: "lib",
          data: {
            name,
            root: project.root,
            // Nx's task graph creation writes into the dependsOn it reads.
            targets: Object.fromEntries(
              Object.entries(project.targets ?? {}).map(([target, configuration]) => [
                target,
                configuration.dependsOn === undefined
                  ? { ...configuration }
                  : { ...configuration, dependsOn: structuredClone(configuration.dependsOn) },
              ]),
            ),
          },
        },
      ]),
    ),
    dependencies: Object.fromEntries(
      Object.keys(setting.merged).map((name) => [
        name,
        (setting.edges[name] ?? []).map((target) => ({ source: name, target, type: "static" })),
      ]),
    ),
    externalNodes: {},
  };
  let graph: PlannedTaskGraph | undefined;
  try {
    graph = nx.createTaskGraph(
      source,
      [...new Set(split.map(({ project }) => project))],
      [...new Set(split.map(({ target }) => target))],
    );
  } catch {
    graph = undefined;
  }
  const result: PlannedTaskGraph = graph ?? {
    roots: [],
    tasks: {},
    dependencies: {},
    continuousDependencies: {},
  };
  for (const [index, task] of tasks.entries()) {
    if (result.tasks[task] === undefined) {
      result.tasks[task] = { id: task, target: split[index], outputs: [], overrides: {} } as never;
      result.dependencies[task] = [];
      result.continuousDependencies ??= {};
    }
  }
  return result;
}

// The project graph of one side, as Nx's planner reads it, with the targets
// of the tasks of `taskGraph`.
function plannedGraph(
  setting: PlanSetting,
  side: string,
  withEdges: boolean,
  taskGraph: PlannedTaskGraph,
): PlannedGraph {
  const own = setting.sides[side] ?? new Map<string, PlannedProject>();
  const wanted = new Map<string, Set<string>>();
  for (const { target } of Object.values(taskGraph.tasks)) {
    const names = wanted.get(target.project) ?? new Set<string>();
    names.add(target.target);
    wanted.set(target.project, names);
  }
  const nodes: PlannedGraph["nodes"] = {};
  for (const [name, project] of Object.entries(setting.merged)) {
    const replaced = own.get(name);
    const targets: PlannedProject["targets"] = {};
    for (const target of wanted.get(name) ?? []) {
      const configuration = replaced?.targets[target] ?? project.targets?.[target];
      if (configuration !== undefined) {
        targets[target] = {
          executor: configuration.executor as string | undefined,
          inputs: configuration.inputs as unknown[] | undefined,
          outputs: configuration.outputs as string[] | undefined,
        };
      }
    }
    nodes[name] = {
      root: project.root,
      ...((replaced ?? project).namedInputs === undefined
        ? {}
        : { namedInputs: (replaced ?? project).namedInputs as Record<string, unknown[]> }),
      tags: project.tags ?? [],
      targets,
    };
  }
  return {
    nodes,
    dependencies: Object.fromEntries(
      Object.keys(nodes).map((name) => [
        name,
        withEdges ? (setting.edges[name] ?? []).filter((target) => target in nodes) : [],
      ]),
    ),
    externalNodes: setting.externalNodes,
  };
}

function firstLine(error: Error | undefined): string {
  return (error?.message ?? "no plan").split("\n")[0];
}

/**
 * The files that Nx hashes a task's file sets from, as `createDependencies`
 * receives them in its `fileMap`: every file that Nx tracks, and those of
 * each project.
 */
export interface PlanFiles {
  /** By project name, the paths of the project's files, relative to the repository root. */
  byProject: Readonly<Record<string, readonly string[]>>;
  /** Every file of the workspace, those of projects included. */
  all: readonly string[];
}

/** What one hash plan leaves out of what another hashes (`DES-TARGET-DEFAULT-GUARD`, "Other layers"). */
export interface PlanLoss {
  /** Files that the expected plan hashes now and the merged one does not, sorted. */
  files: string[];
  /**
   * Instructions of the expected plan other than file sets of a project or
   * of the workspace, such as `env:RUSTFLAGS`, a runtime command or the
   * output files of a dependency task, that the merged plan lacks.
   */
  instructions: string[];
}

/** Whether a {@link PlanLoss} holds nothing. */
export function isEmptyLoss({ files, instructions }: PlanLoss): boolean {
  return files.length === 0 && instructions.length === 0;
}

/** One instruction of a native plan, as far as the comparison reads it. */
type Instruction =
  | { kind: "workspace"; patterns: string[] }
  | { kind: "project"; project: string; patterns: string[] }
  | { kind: "other" };

/**
 * What the plan `merged` leaves out of what the plan `expected` hashes, both
 * plans of one task as Nx's native planner gives them ({@link NxHashPlanning}).
 *
 * An instruction of `expected` that `merged` holds as well hashes the same
 * things in both, since Nx hashes a task by its instructions alone. Of the
 * others, a file set of a project or of the workspace is expanded to the
 * files that Nx hashes for it now, with the glob engine of Nx's task hasher
 * and the files of `files`, and each of those files counts as kept where a
 * file set of `merged` hashes it; every other instruction counts as lost.
 * A negated pattern therefore takes from the key only the files that it
 * leaves out now: graph creation runs again whenever a file is added or
 * removed, and compares again with the files as they are then.
 *
 * Where it cannot tell which files an instruction means, as for a file set
 * whose patterns it cannot split, it takes the instruction as lost on the
 * expected side and as hashing nothing on the merged side, so that it never
 * concludes that nothing was lost when something may have been.
 *
 * @param projects The roots of the projects of the graph that the plans were made in, by name.
 */
export function planLoss(
  merged: readonly string[],
  expected: readonly string[],
  files: PlanFiles,
  projects: Readonly<Record<string, string>>,
  nx: Pick<NxHashPlanning, "matchGlobPaths">,
): PlanLoss {
  return planComparer(files, projects, nx)(merged, expected);
}

/**
 * {@link planLoss} for many pairs of plans in one graph, which keeps what it
 * learns about an instruction for the next pair.
 *
 * Before any file is matched, a file set of the expected plan counts as kept
 * where file sets of the merged plan of the same kind, and of the same
 * project, hold each of its patterns without a negated pattern that it lacks:
 * every file that it hashes then matches one of them, since Nx reads equal
 * patterns alike. Only the rest is expanded, to the files under the literal
 * folder of a pattern.
 */
// @mara implements DES-TARGET-DEFAULT-GUARD
export function planComparer(
  files: PlanFiles,
  projects: Readonly<Record<string, string>>,
  nx: Pick<NxHashPlanning, "matchGlobPaths">,
): (merged: readonly string[], expected: readonly string[]) => PlanLoss {
  const names = Object.keys(projects).sort((a, b) => b.length - a.length);
  const parsed = new Map<string, Instruction>();
  const parse = (text: string): Instruction => {
    let found = parsed.get(text);
    if (found === undefined) {
      found = parseInstruction(text, names, projects);
      parsed.set(text, found);
    }
    return found;
  };
  const expansions = new Map<string, string[]>();
  const expand = (text: string, instruction: FileSet): string[] => {
    let found = expansions.get(text);
    if (found === undefined) {
      found = matchingFiles(instruction, files, nx, "over");
      expansions.set(text, found);
    }
    return found;
  };
  const ownFiles = new Map<string, Set<string>>();
  const filesOf = (project: string): Set<string> => {
    let own = ownFiles.get(project);
    if (own === undefined) {
      own = new Set(files.byProject[project] ?? []);
      ownFiles.set(project, own);
    }
    return own;
  };
  return (merged, expected) => {
    const inMerged = new Set(merged);
    const missing = expected.filter((instruction) => !inMerged.has(instruction));
    const loss: PlanLoss = { files: [], instructions: [] };
    if (missing.length === 0) {
      return loss;
    }
    const mergedSets = merged
      .map(parse)
      .filter((instruction): instruction is FileSet => instruction.kind !== "other");
    const candidates = new Set<string>();
    for (const text of missing) {
      const instruction = parse(text);
      if (instruction.kind === "other") {
        loss.instructions.push(text);
      } else if (!coveredByPatterns(instruction, mergedSets)) {
        for (const file of expand(text, instruction)) {
          candidates.add(file);
        }
      }
    }
    let open = [...candidates];
    for (const instruction of mergedSets) {
      if (open.length === 0) {
        break;
      }
      const own = instruction.kind === "project" ? filesOf(instruction.project) : undefined;
      const within = own === undefined ? open : open.filter((file) => own.has(file));
      if (within.length > 0) {
        const kept = new Set(matchWith(nx, globsOf(instruction, "under"), within));
        open = open.filter((file) => !kept.has(file));
      }
    }
    loss.files = open.sort(compare);
    return loss;
  };
}

/** A file set of a project or of the workspace. */
type FileSet = Exclude<Instruction, { kind: "other" }>;

// Whether file sets of `merged` of the same kind and project hash every
// file that `expected` hashes, by their patterns alone: each positive
// pattern of `expected`, or with none its everything, is in one whose
// negated patterns are all in `expected`, or one without positive patterns.
function coveredByPatterns(expected: FileSet, merged: readonly FileSet[]): boolean {
  const own = patternsOf(expected);
  const usable = merged.filter(
    (set) =>
      set.kind === expected.kind &&
      (set.kind !== "project" || expected.kind !== "project" || set.project === expected.project) &&
      patternsOf(set).negated.every((pattern) => own.negatedSet.has(pattern)),
  );
  if (usable.some((set) => patternsOf(set).positive.size === 0)) {
    return true;
  }
  if (own.positive.size === 0) {
    return false;
  }
  return [...own.positive].every((pattern) =>
    usable.some((set) => patternsOf(set).positive.has(pattern)),
  );
}

const patternSets = new WeakMap<
  FileSet,
  { positive: Set<string>; negated: string[]; negatedSet: Set<string> }
>();

// The positive and the negated patterns of a file set.
function patternsOf(set: FileSet): {
  positive: Set<string>;
  negated: string[];
  negatedSet: Set<string>;
} {
  let found = patternSets.get(set);
  if (found === undefined) {
    const negated = set.patterns.filter((pattern) => pattern.startsWith("!"));
    found = {
      positive: new Set(set.patterns.filter((pattern) => !pattern.startsWith("!"))),
      negated,
      negatedSet: new Set(negated),
    };
    patternSets.set(set, found);
  }
  return found;
}

// The files of `within` that `globs` match.
function matchWith(
  nx: Pick<NxHashPlanning, "matchGlobPaths">,
  globs: string[],
  within: readonly string[],
): string[] {
  if (globs.length === 0 || within.length === 0) {
    return [];
  }
  const matches = nx.matchGlobPaths(globs, [...within]);
  return within.filter((_, index) => matches[index]);
}

// The files that a file-set instruction hashes now: over-approximated where
// the glob rule is uncertain ("over"), under-approximated otherwise ("under").
function matchingFiles(
  instruction: FileSet,
  files: PlanFiles,
  nx: Pick<NxHashPlanning, "matchGlobPaths">,
  approximation: Approximation,
): string[] {
  const globs = globsOf(instruction, approximation);
  const all =
    instruction.kind === "project" ? (files.byProject[instruction.project] ?? []) : files.all;
  // Only a file under the literal folder of a positive pattern can match.
  const folders = globs.filter((glob) => !glob.startsWith("!")).map((glob) => literalFolder(glob));
  const within =
    folders.length === 0 || folders.includes("")
      ? all
      : all.filter((file) =>
          folders.some((folder) => file === folder || file.startsWith(`${folder}/`)),
        );
  return matchWith(nx, globs, within);
}

// The leading segments of a glob without glob syntax, joined; "" for none.
function literalFolder(glob: string): string {
  const literal: string[] = [];
  for (const segment of glob.split("/")) {
    if (segment === "" || globSyntax.test(segment)) {
      break;
    }
    literal.push(segment);
  }
  return literal.join("/");
}

/** Which way an uncertain reading of a glob errs: towards more files or towards fewer. */
type Approximation = "over" | "under";

// The globs that Nx's hasher matches for a file-set instruction: those of
// a workspace file set without their `{workspaceRoot}/`, which Nx drops
// from a pattern without it, each read as a path or a pattern.
function globsOf(instruction: FileSet, approximation: Approximation): string[] {
  const patterns =
    instruction.kind === "project"
      ? instruction.patterns
      : instruction.patterns.flatMap((pattern) => {
          const negated = pattern.startsWith("!");
          const body = negated ? pattern.slice(1) : pattern;
          const prefix = "{workspaceRoot}/";
          return body.startsWith(prefix)
            ? [`${negated ? "!" : ""}${body.slice(prefix.length)}`]
            : [];
        });
  return patterns.flatMap((pattern) => pathOrEverythingUnder(pattern, approximation));
}

/** Characters that can start glob syntax in a segment (`GLOB_SYNTAX` in Nx's `glob_parser.rs`). */
const globSyntax = /[*?[\]{}()!+@\\]/;

/**
 * A file-set entry as Nx's hasher reads it (`path_or_everything_under` in
 * Nx's `glob/glob_transform.rs`): one that names a path without glob syntax
 * means that file, or that directory and everything under it, so it stands
 * for both; one with a pattern, or that ends in `/`, stays as it is. A
 * segment with characters that may start glob syntax, such as `@types`,
 * which Nx's parser may still read as a name, is uncertain: the reading
 * that matches more files is taken for `over` and the one that matches
 * fewer for `under`.
 */
function pathOrEverythingUnder(pattern: string, approximation: Approximation): string[] {
  const negated = pattern.startsWith("!");
  const body = negated ? pattern.slice(1) : pattern;
  if (body === "" || body.endsWith("/")) {
    return [pattern];
  }
  const segments = body.split("/");
  const plain = segments.every((segment) => segment !== "" && !globSyntax.test(segment));
  // A negated entry that stands for more matches fewer files.
  const wantsMore = (approximation === "over") !== negated;
  return plain || wantsMore ? [pattern, `${pattern}/**`] : [pattern];
}

/**
 * The kind of an instruction from the string that Nx's planner gives for it
 * (`Display for HashInstruction` in Nx's `tasks/types.rs`): a workspace file
 * set as `workspace:[<patterns>]`, a project's file set as
 * `<project>:<patterns>`, each pattern resolved against the project's root,
 * and every other instruction as something else. A string that could be read
 * either way, such as one whose patterns do not lie under the project's root,
 * is something else, which the comparison then needs to find unchanged.
 */
function parseInstruction(
  text: string,
  names: readonly string[],
  projects: Readonly<Record<string, string>>,
): Instruction {
  if (/^(env|runtime|cwd|io-snapshot|json):/.test(text) || text.startsWith("files:[")) {
    return { kind: "other" };
  }
  if (text.startsWith("workspace:[") && text.endsWith("]")) {
    const patterns = splitPatterns(text.slice("workspace:[".length, -1));
    return patterns.every((pattern) => /^!?\{workspaceRoot\}\//.test(pattern))
      ? { kind: "workspace", patterns }
      : { kind: "other" };
  }
  const project = names.find((name) => text.startsWith(`${name}:`));
  if (project === undefined) {
    return { kind: "other" };
  }
  const rest = text.slice(project.length + 1);
  if (rest === "ProjectConfiguration" || rest === "TsConfig" || rest.startsWith("json:")) {
    return { kind: "other" };
  }
  const root = projects[project];
  const patterns = splitPatterns(rest);
  const underRoot = (pattern: string) => {
    const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
    return root === "." ? body !== "" : body.startsWith(`${root}/`);
  };
  return patterns.length > 0 && patterns.every(underRoot)
    ? { kind: "project", project, patterns }
    : { kind: "other" };
}

// The patterns that Nx joined with commas, split at the commas outside
// braces and brackets.
function splitPatterns(joined: string): string[] {
  const patterns: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < joined.length; index++) {
    const char = joined[index];
    if (char === "{" || char === "[") {
      depth++;
    } else if ((char === "}" || char === "]") && depth > 0) {
      depth--;
    } else if (char === "," && depth === 0) {
      patterns.push(joined.slice(start, index));
      start = index + 1;
    }
  }
  patterns.push(joined.slice(start));
  return patterns;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
