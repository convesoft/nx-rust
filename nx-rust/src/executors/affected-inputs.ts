import type { ProjectGraph } from "@nx/devkit";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isRecord, messageOf } from "../common";
import {
  loadHashPlanInspector,
  loadNxNative,
  loadTaskHasher,
  loadWorkspaceContext,
  type MatchGlobPaths,
  NxBridgeError,
  type NxHashPlanInspector,
  type NxTaskHasher,
} from "../compatibility/nx-bridge";
import { NxTaskFilesError, toTaskFilesError } from "./nx-task-files";

export interface TaskInputs {
  files: ReadonlySet<string>;
  environment: readonly string[];
  runtime: readonly string[];
}

export interface InputPlacement {
  inputs: ReadonlyMap<string, TaskInputs>;
  owners(path: string): string[] | undefined;
}

const nonFilesetKeys = ["env", "runtime", "externalDependencies", "dependentTasksOutputFiles"];

/**
 * Inspects task inputs via Nx's `HashPlanInspector` and places paths among owning projects.
 * Deleted or renamed paths fall back to Nx's expanded fileset globs only when that expansion
 * reproduces every task's inspected files.
 */
// @mara implements REQ-SELECTION-SAFETY
export async function inputPlacement(
  root: string,
  projectGraph: ProjectGraph,
  nxJson: unknown,
  projects: readonly string[],
  target: string,
): Promise<InputPlacement> {
  let Inspector: new (...args: unknown[]) => NxHashPlanInspector;
  try {
    Inspector = loadHashPlanInspector(root).HashPlanInspector;
  } catch (error) {
    if (error instanceof NxBridgeError) throw toTaskFilesError(error);
    throw error;
  }
  const inspector = new Inspector(projectGraph, root, nxJson);
  await inspector.init();
  const inputs = new Map<string, TaskInputs>();
  for (const project of projects) {
    let inspected: ReturnType<NxHashPlanInspector["inspectTaskInputs"]>;
    try {
      inspected = inspector.inspectTaskInputs({ project, target }, {}, {}, true);
    } catch (error) {
      throw new NxTaskFilesError(
        `HashPlanInspector of the installed Nx cannot inspect ${project}:${target} (${messageOf(error).split("\n")[0]})`,
      );
    }
    const {
      files,
      environment = [],
      runtime = [],
    } = (inspected?.[`${project}:${target}`] ?? {}) as {
      files?: unknown;
      environment?: unknown;
      runtime?: unknown;
    };
    if (!isStringList(files) || !isStringList(environment) || !isStringList(runtime)) {
      throw new NxTaskFilesError(
        `the inputs that HashPlanInspector of the installed Nx gives for ${project}:${target} hold no list of files, variables or commands`,
      );
    }
    inputs.set(project, { files: new Set(files), environment, runtime });
  }
  let listed: Set<string> | undefined;
  let globs: { placement: ((path: string) => string[] | undefined) | undefined } | undefined;
  return {
    inputs,
    owners(path) {
      listed ??= workspaceFiles(root);
      if (listed === undefined) return undefined;
      if (existsOnDisk(join(root, path))) {
        // Nx can reuse another process's scan even after reset; a file missing from that scan
        // can have incomplete owners even if an `includeIgnored` fileset found it directly.
        if (!listed.has(path) && !path.startsWith("../")) return undefined;
        return projects.filter((project) => inputs.get(project)?.files.has(path) === true);
      }
      globs ??= {
        placement: globPlacement(root, projectGraph, nxJson, projects, inputs, target, listed),
      };
      return globs.placement?.(path);
    },
  };
}

function workspaceFiles(root: string): Set<string> | undefined {
  try {
    const { globWithWorkspaceContextSync: glob } = loadWorkspaceContext(root, [
      "globWithWorkspaceContextSync",
    ]);
    const files = glob(root, ["**/*"]);
    return isStringList(files) ? new Set(files) : undefined;
  } catch {
    return undefined;
  }
}

function existsOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return existsSync(path);
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

interface FilesetGroup {
  project?: string;
  positive: string[];
  negative: string[];
}

// Deleted-file fallback: trusts Nx's fileset expansion only when it matches `inspected` on live files.
function globPlacement(
  root: string,
  graph: ProjectGraph,
  nxJson: unknown,
  projects: readonly string[],
  inspected: ReadonlyMap<string, TaskInputs>,
  target: string,
  everyFile: ReadonlySet<string>,
): ((path: string) => string[] | undefined) | undefined {
  let hasher: NxTaskHasher;
  let match: MatchGlobPaths;
  const all = [...everyFile];
  try {
    hasher = loadTaskHasher(root);
    match = loadNxNative(root).matchGlobPaths;
  } catch {
    return undefined;
  }
  const roots = Object.entries(graph.nodes)
    .map(([name, node]) => ({ name, root: normalizeRoot(node.data.root) }))
    .sort((a, b) => b.root.length - a.root.length);
  const ownerOf = (path: string) =>
    roots.find(({ root: folder }) => folder === "" || path.startsWith(`${folder}/`))?.name;
  const groups = new Map<string, FilesetGroup[]>();
  try {
    for (const project of projects) {
      const resolved = filesetGroups(project, graph, nxJson, hasher, target);
      if (resolved === undefined) return undefined;
      groups.set(project, resolved);
    }
  } catch {
    return undefined;
  }
  const matches = (group: FilesetGroup, paths: string[]): boolean[] => {
    const projectRoot =
      group.project === undefined ? "" : normalizeRoot(graph.nodes[group.project]?.data.root ?? "");
    const prefix = projectRoot === "" ? "" : `${projectRoot}/`;
    const expand = (p: string) =>
      p.replace(/^\{workspaceRoot\}\/?/, "").replace(/^\{projectRoot\}\/?/, prefix);
    const positive = group.positive.map(expand);
    const negative = group.negative.map(expand);
    const hit = positive.length === 0 ? paths.map(() => true) : match(positive, paths);
    const excluded = negative.length === 0 ? paths.map(() => false) : match(negative, paths);
    return paths.map(
      (path, i) =>
        (group.project === undefined || ownerOf(path) === group.project) && hit[i] && !excluded[i],
    );
  };
  for (const project of projects) {
    const expected = inspected.get(project)?.files ?? new Set<string>();
    const found = new Set<string>();
    for (const group of groups.get(project) ?? []) {
      matches(group, all).forEach((hit, i) => {
        if (hit) found.add(all[i]);
      });
    }
    // `includeIgnored` files aren't in `everyFile` (full suite runs anyway); repo-root files
    // (`nx.json`, `.gitignore`, root tsconfig) are implicitly added by Nx without a fileset.
    const visible = [...expected].filter((file) => everyFile.has(file));
    if (
      ![...found].every((file) => expected.has(file)) ||
      !visible.every((file) => found.has(file) || !file.includes("/"))
    ) {
      return undefined;
    }
  }
  return (path) =>
    // Repo-root files may be implicitly added to every task by Nx.
    !path.includes("/")
      ? [...projects]
      : projects.filter((project) =>
          (groups.get(project) ?? []).some((group) => matches(group, [path])[0]),
        );
}

function filesetGroups(
  project: string,
  graph: ProjectGraph,
  nxJson: unknown,
  hasher: NxTaskHasher,
  target: string,
): FilesetGroup[] | undefined {
  if (graph.nodes[project] === undefined) return undefined;
  const inputs = hasher.getInputs({ target: { project, target } }, graph, nxJson);
  if (inputs.projectInputs.length > 0) return undefined;
  const groups: FilesetGroup[] = [];
  const add = (owner: string, expanded: unknown[]): boolean => {
    const own: FilesetGroup = { project: owner, positive: [], negative: [] };
    const workspace: FilesetGroup = { positive: [], negative: [] };
    for (const entry of expanded) {
      const fileset =
        typeof entry === "string" ? entry : isRecord(entry) ? entry.fileset : undefined;
      if (fileset === undefined) {
        if (isRecord(entry) && nonFilesetKeys.some((key) => key in entry)) continue;
        return false;
      }
      if (typeof fileset !== "string") return false;
      const negated = fileset.startsWith("!");
      const pattern = negated ? fileset.slice(1) : fileset;
      const bucket = pattern.startsWith("{workspaceRoot}") ? workspace : own;
      (negated ? bucket.negative : bucket.positive).push(pattern);
    }
    if (own.positive.length > 0) groups.push(own);
    if (workspace.positive.length > 0) groups.push(workspace);
    return true;
  };
  const named = (name: string) => hasher.getNamedInputs(nxJson, graph.nodes[name]);
  if (!add(project, hasher.expandSingleProjectInputs(inputs.selfInputs, named(project)))) {
    return undefined;
  }
  for (const dep of dependenciesOf(project, graph)) {
    const defs = named(dep);
    for (const { input } of inputs.depsInputs) {
      if (defs[input] !== undefined && !add(dep, hasher.expandNamedInput(input, defs))) {
        return undefined;
      }
    }
    if (
      !add(
        dep,
        inputs.depsFilesets.map(({ fileset }) => ({ fileset })),
      )
    )
      return undefined;
  }
  return groups;
}

function dependenciesOf(project: string, graph: ProjectGraph): string[] {
  const seen = new Set<string>();
  const visit = (name: string) => {
    for (const edge of graph.dependencies[name] ?? []) {
      if (
        graph.nodes[edge.target] !== undefined &&
        !seen.has(edge.target) &&
        edge.target !== project
      ) {
        seen.add(edge.target);
        visit(edge.target);
      }
    }
  };
  visit(project);
  return [...seen];
}

function normalizeRoot(root: string): string {
  return root === "." ? "" : root.replace(/\/$/, "");
}
