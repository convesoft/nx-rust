import type {
  CreateDependenciesContext,
  NxJsonConfiguration,
  ProjectConfiguration,
  TargetConfiguration,
} from "@nx/devkit";
import { compareText, isRecord } from "../common";
import {
  loadDevkitInternals,
  loadPackageJsonPlugin,
  loadProjectJsonPlugin,
  loadProjectNodesManager,
  type NxDependencyGraph,
  type NxRootMapProject,
  type NxSourceMaps,
  readNxPackageVersion,
} from "../compatibility/nx-bridge";
import { withNxBridge } from "./nx-internals";
import { isThisPlugin, pluginPackageName } from "./plugin-package";
import { type CargoProject, projectNodes } from "./projects";
import { targetCargoMetadataKey } from "./targets";

export type TargetDefaultsContext = Pick<
  CreateDependenciesContext,
  "projects" | "nxJsonConfiguration" | "workspaceRoot" | "fileMap"
>;
export type TargetDefaultsInternals = ReturnType<typeof loadTargetDefaultsInternals>;
export type TargetDefaultsResults = ReturnType<
  TargetDefaultsInternals["createTargetDefaultsResults"]
>;
export type AppliedEntry = { key: string; indices?: number[] };
export type OptionPlace = {
  project: CargoProject;
  target: string;
  configuration?: string;
  option: string;
};
export type OptionOrigin = { file: string } | AppliedEntry;
type DefaultNode = { file: string; project: NxRootMapProject };
type Layers = {
  specified: Record<string, NxRootMapProject>;
  targetDefaults: TargetDefaultsResults;
  mayApply: TargetDefaultsResults[];
  defaults: DefaultNode[];
};

export const spread = "...";
const unnamedSource = "\0another plugin";

// Nx's `getMergeValueResult` keeps the first plugin that set an executor as the target's
// source when this plugin sets the same executor, so `filter.plugin` may see another plugin.
export function otherSourcePlugins(
  targetDefaults: Record<string, unknown>,
  plugin: string | undefined,
  nxJson: NxJsonConfiguration,
  workspaceRoot: string,
): string[] {
  if (!(nxJson.plugins ?? []).some((e) => !isThisPlugin(e, workspaceRoot))) return [];
  const named = new Set<string>();
  for (const value of Object.values(targetDefaults)) {
    for (const el of Array.isArray(value) ? value : [value]) {
      const f = isRecord(el) ? el.filter : undefined;
      if (isRecord(f) && typeof f.plugin === "string" && f.plugin !== plugin) named.add(f.plugin);
    }
  }
  return [...named, unnamedSource];
}

// Plugins listed after this plugin's first entry can merge over and replace its lists.
export function laterPlugins(nxJson: NxJsonConfiguration, workspaceRoot: string): string[] {
  const names = (nxJson.plugins ?? []).map((e) => (typeof e === "string" ? e : e.plugin));
  const first = names.findIndex((n) => isThisPlugin(n, workspaceRoot));
  return [...new Set(names.slice(first + 1).filter((n) => !isThisPlugin(n, workspaceRoot)))];
}

export function byKey(entries: readonly AppliedEntry[]): AppliedEntry[] {
  const joined: AppliedEntry[] = [];
  for (const entry of entries) {
    const same = joined.find(({ key }) => key === entry.key);
    if (same === undefined) {
      joined.push(
        entry.indices ? { key: entry.key, indices: [...entry.indices] } : { key: entry.key },
      );
    } else if (entry.indices !== undefined) {
      same.indices = [...new Set([...(same.indices ?? []), ...entry.indices])].sort(
        (a, b) => a - b,
      );
    }
  }
  return joined;
}

export const isInferred = (target: TargetConfiguration): boolean =>
  target.metadata?.[targetCargoMetadataKey] !== undefined;

// Matches `isGlobPattern` in `nx/src/utils/globs.js`.
export const isGlobPattern = (name: string): boolean => /[*|{}()[]/.test(name);

// `package.json` and `project.json` in each root, plus root `package.json` because
// Nx's package.json plugin uses it to decide workspace membership.
export const declarationFiles = (
  roots: readonly string[],
  hasFile: (file: string) => boolean,
): string[] =>
  [
    ...new Set([
      ...roots.flatMap((r) =>
        ["package.json", "project.json"].map((n) => (r === "." ? n : `${r}/${n}`)),
      ),
      "package.json",
    ]),
  ].filter(hasFile);

async function rebuildLayers(
  nx: TargetDefaultsInternals,
  projects: readonly CargoProject[],
  plugin: string | undefined,
  context: TargetDefaultsContext,
  view?: {
    declared?: (project: CargoProject, target: TargetConfiguration) => TargetConfiguration;
    asMerged?: ReadonlyMap<string, ProjectConfiguration>;
    otherSources: readonly string[];
    files?: string[];
  },
): Promise<Layers> {
  const nxJson = context.nxJsonConfiguration ?? {};
  const specified: Record<string, NxRootMapProject> = {};
  const sourceMaps: NxSourceMaps = {};
  for (const [index, [manifest, result]] of projectNodes(projects).entries()) {
    for (const [root, project] of Object.entries(result.projects ?? {})) {
      const node = structuredClone({ ...project, root }) as NxRootMapProject;
      if (view?.declared && node.targets) {
        node.targets = Object.fromEntries(
          Object.entries(node.targets).map(([n, t]) => [n, view.declared!(projects[index], t)]),
        );
      }
      nx.mergeProject(specified, node, sourceMaps, [manifest, plugin ?? ""], false);
    }
  }
  const files =
    view?.files ??
    declarationFiles(
      projects.map(({ root }) => root),
      (
        (seen) => (file: string) =>
          seen.has(file)
      )(
        new Set(
          [
            ...Object.values(context.fileMap?.projectFileMap ?? {}).flat(),
            ...(context.fileMap?.nonProjectFiles ?? []),
          ].map(({ file }) => file),
        ),
      ),
    );
  const defaults = await nx.defaultNodes(files, nxJson, context.workspaceRoot);
  // Nx stages default-plugin nodes with `deferSpreadsWithoutBase: true` before synthesis.
  const staged: Record<string, NxRootMapProject> = {};
  for (const { project } of defaults)
    nx.mergeProject(staged, structuredClone(project), undefined, undefined, true);
  // Synthesis filters read merged name and tags, including those added by other plugins.
  const seen = structuredClone(specified);
  for (const [root, project] of Object.entries(seen)) {
    const merged = view?.asMerged?.get(root);
    if (merged !== undefined) {
      project.name = merged.name ?? project.name;
      project.tags = [...new Set([...(project.tags ?? []), ...(merged.tags ?? [])])];
    }
  }
  const synthesis = (source: string | undefined) => {
    const maps: NxSourceMaps =
      source === undefined
        ? sourceMaps
        : Object.fromEntries(
            Object.entries(sourceMaps).map(([r, keys]) => [
              r,
              Object.fromEntries(
                Object.entries(keys).map(([k, [f, from]]) => [
                  k,
                  [f, from === (plugin ?? "") ? source : from] as [string | null, string],
                ]),
              ),
            ]),
          );
    return nx.createTargetDefaultsResults(
      structuredClone(seen),
      structuredClone(staged),
      nxJson,
      maps,
    );
  };
  const targetDefaults = synthesis(undefined);
  return {
    specified,
    targetDefaults,
    mayApply: [targetDefaults, ...(view?.otherSources ?? []).map(synthesis)],
    defaults,
  };
}

export async function rebuildProjects(
  nx: TargetDefaultsInternals,
  projects: readonly CargoProject[],
  plugin: string | undefined,
  context: TargetDefaultsContext,
  targetDefaults: Record<string, unknown>,
  view?: {
    declared?: (project: CargoProject, target: TargetConfiguration) => TargetConfiguration;
    asMerged?: ReadonlyMap<string, ProjectConfiguration>;
    files?: string[];
  },
) {
  const layers = await rebuildLayers(nx, projects, plugin, context, {
    ...view,
    otherSources: otherSourcePlugins(
      targetDefaults,
      plugin,
      context.nxJsonConfiguration ?? {},
      context.workspaceRoot,
    ),
  });
  const applied = layers.mayApply.map((results) => appliedElements(results, targetDefaults));
  type Entry = {
    without: NxRootMapProject;
    sources: { rebuilt: NxRootMapProject; byTarget: Map<string, AppliedEntry> | undefined }[];
  };
  const cache = new Map<string, Entry>();
  return {
    layers,
    rebuildFor(root: string): Entry {
      let entry = cache.get(root);
      if (entry === undefined) {
        entry = {
          without: rebuild(nx, layers, root, undefined),
          sources: layers.mayApply.map((results, i) => ({
            rebuilt: rebuild(nx, layers, root, results),
            byTarget: applied[i].get(root),
          })),
        };
        cache.set(root, entry);
      }
      return entry;
    },
  };
}

function rebuild(
  nx: TargetDefaultsInternals,
  layers: Layers,
  root: string,
  targetDefaults: TargetDefaultsResults | undefined,
): NxRootMapProject {
  const rootMap: Record<string, NxRootMapProject> = {};
  const merge = (p: NxRootMapProject | undefined) => {
    if (p !== undefined)
      nx.mergeProject(rootMap, structuredClone({ ...p, root }), undefined, undefined, false);
  };
  merge(layers.specified[root]);
  for (const [, , result] of targetDefaults ?? []) merge(result.projects?.[root]);
  for (const { project } of layers.defaults) if (project.root === root) merge(project);
  return rootMap[root] ?? { root };
}

// Nx 24 uses the configured specifier for a plugin resolved to a file (`getPluginPathAndName`).
export function pluginEntryNameIn(
  nxJson: NxJsonConfiguration | undefined,
  workspaceRoot: string,
  entryIndex: number | undefined,
): string {
  const entries = nxJson?.plugins ?? [];
  const entry =
    entryIndex === undefined
      ? entries.find((c) => isThisPlugin(c, workspaceRoot))
      : entries[entryIndex];
  return typeof entry === "string" ? entry : (entry?.plugin ?? pluginPackageName);
}

export const pluginEntryName = (plugin: unknown): string | undefined =>
  isRecord(plugin) && typeof plugin.name === "string" ? plugin.name : undefined;

// @mara implements REQ-TARGET-DEFAULT-GUARD
export async function optionOrigins(
  places: readonly OptionPlace[],
  context: TargetDefaultsContext,
  plugin: string | undefined,
  internals: TargetDefaultsInternals,
): Promise<(OptionOrigin | undefined)[]> {
  if (places.length === 0) return [];
  const projects = [...new Set(places.map(({ project }) => project))];
  const layers = await rebuildLayers(internals, projects, plugin, context);
  const defaults = context.nxJsonConfiguration?.targetDefaults;
  return places.map((place) => {
    const sets = (project: NxRootMapProject | undefined) => {
      const target = project?.targets?.[place.target];
      const values: unknown =
        place.configuration === undefined
          ? target?.options
          : target?.configurations?.[place.configuration];
      return isRecord(values) && Object.prototype.hasOwnProperty.call(values, place.option);
    };
    const node = [...layers.defaults]
      .reverse()
      .find(({ project }) => project.root === place.project.root && sets(project));
    if (node !== undefined) return { file: node.file };
    const element = [...layers.targetDefaults]
      .reverse()
      .find(([, , result]) => sets(result.projects?.[place.project.root]));
    return element === undefined
      ? undefined
      : appliedEntry(element[1], isRecord(defaults) ? defaults : {});
  });
}

export function loadTargetDefaultsInternals(
  workspaceRoot: string,
  load: (path: string) => unknown = require,
) {
  return withNxBridge(
    () => {
      const devkit = loadDevkitInternals(
        workspaceRoot,
        [
          "createTargetDefaultsResults",
          "findMatchingTargetNames",
          "expandDependencyConfigSyntaxSugar",
          "normalizeDependencyConfigProjects",
        ],
        { load },
      );
      const { mergeProjectConfigurationIntoRootMap: mergeIntoRootMap } = loadProjectNodesManager(
        workspaceRoot,
        { load },
      );
      const { createNodes: packageJson } = loadPackageJsonPlugin(workspaceRoot, { load });
      const { createNodes: projectJson } = loadProjectJsonPlugin(workspaceRoot, { load });
      return {
        createTargetDefaultsResults: devkit.createTargetDefaultsResults,
        mergeProject: (
          rootMap: Record<string, NxRootMapProject>,
          project: NxRootMapProject,
          sourceMaps: NxSourceMaps | undefined,
          sourceInformation: [string | null, string] | undefined,
          deferSpreadsWithoutBase: boolean,
        ) =>
          mergeIntoRootMap(
            rootMap,
            project,
            sourceMaps,
            sourceInformation,
            undefined,
            deferSpreadsWithoutBase,
          ),
        async defaultNodes(files: string[], nxJson: object, root: string): Promise<DefaultNode[]> {
          const context = { nxJsonConfiguration: nxJson, workspaceRoot: root };
          const nodes: DefaultNode[] = [];
          // Match the order in which Nx runs its default plugins.
          for (const [createNodes, given] of [
            [packageJson, files],
            [projectJson, files.filter((f) => f.endsWith("project.json"))],
          ] as const) {
            if (given.length === 0) continue;
            for (const [file, result] of await createNodes(given, undefined, context)) {
              for (const [projectRoot, project] of Object.entries(result?.projects ?? {})) {
                nodes.push({ file, project: { ...project, root: projectRoot } });
              }
            }
          }
          return nodes;
        },
        keyMayApply: (key: string, targetName: string, executor: string | undefined): boolean =>
          key === executor ||
          key === targetName ||
          devkit.findMatchingTargetNames(key, [targetName]).length > 0,
        normaliseDependency: (entry: unknown, project: string, graph: NxDependencyGraph) =>
          devkit.normalizeDependencyConfigProjects(
            devkit.expandDependencyConfigSyntaxSugar(structuredClone(entry), graph, project),
            project,
            graph,
          ),
      };
    },
    (error) => {
      const problem =
        error.failure.kind === "load"
          ? `${error.failure.module} could not be loaded (${error.failure.fullReason})`
          : error.message;
      const nx = readNxPackageVersion(workspaceRoot, load);
      return new Error(
        [
          `nx-rust cannot check what the targetDefaults in nx.json do to Rust targets with ${nx === undefined ? "the installed Nx" : `the installed Nx ${nx}`}: ${problem}.`,
          "nx-rust runs these parts of Nx, which are not public API, to learn what Nx applied to a target. This version of @convesoft/nx-rust supports Nx 24.",
          "Use a supported Nx version, or a version of @convesoft/nx-rust that supports the installed one.",
        ].join("\n"),
      );
    },
  );
}

function appliedElements(
  results: TargetDefaultsResults,
  targetDefaults: Record<string, unknown>,
): Map<string, Map<string, AppliedEntry>> {
  const applied = new Map<string, Map<string, AppliedEntry>>();
  for (const [, file, result] of results) {
    const element = appliedEntry(file, targetDefaults);
    if (element === undefined) continue;
    const { key, indices: [index] = [] } = element;
    for (const [root, project] of Object.entries(result.projects ?? {})) {
      let byTarget = applied.get(root);
      if (byTarget === undefined) applied.set(root, (byTarget = new Map()));
      for (const name of Object.keys(project.targets ?? {})) {
        const entry = byTarget.get(name) ?? { key };
        if (index !== undefined) entry.indices = [...(entry.indices ?? []), index];
        byTarget.set(name, entry);
      }
    }
  }
  return applied;
}

export function appliedEntry(
  file: string,
  targetDefaults: Record<string, unknown>,
): AppliedEntry | undefined {
  const prefix = "nx.json#targetDefaults.";
  if (!file.startsWith(prefix)) return undefined;
  const location = file.slice(prefix.length);
  const indexed = /^(.*)\[(\d+)\]$/.exec(location);
  return indexed !== null && Array.isArray(targetDefaults[indexed[1]])
    ? { key: indexed[1], indices: [Number(indexed[2])] }
    : { key: location };
}

export const includes = (list: readonly unknown[] | undefined, value: unknown): boolean => {
  const wanted = canonical(value);
  return (list ?? []).some((entry) => canonical(entry) === wanted);
};

export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, inner: unknown) =>
    isRecord(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => compareText(a, b)))
      : inner,
  );
