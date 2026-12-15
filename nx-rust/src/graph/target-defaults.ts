import type {
  CreateDependenciesContext,
  RawProjectGraphDependency,
  NxJsonConfiguration,
  ProjectConfiguration,
  TargetConfiguration,
} from "@nx/devkit";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { compareText, formatList, isRecord, pushMap } from "../common";
import type {
  NxDependencyGraph,
  NxNormalisedDependency,
  NxRootMapProject,
} from "../compatibility/nx-bridge";
import type { TargetWarning } from "./collisions";
import { excludedOutputs, missingInputs } from "./target-coverage";
import type { CargoGraph, CargoProject } from "./projects";
import {
  type AppliedEntry,
  appliedEntry,
  byKey,
  canonical,
  declarationFiles,
  includes,
  isGlobPattern,
  isInferred,
  laterPlugins,
  loadTargetDefaultsInternals,
  pluginEntryName,
  pluginEntryNameIn,
  rebuildProjects,
  spread,
  type TargetDefaultsContext,
  type TargetDefaultsInternals,
  type TargetDefaultsResults,
} from "./target-defaults-layers";

export { loadTargetDefaultsInternals };

const checkedFields = ["cache", "inputs", "outputs", "dependsOn"] as const;
type CheckedField = (typeof checkedFields)[number];
const listFields = ["inputs", "outputs", "dependsOn"] as const;
type ListField = (typeof listFields)[number];

type TargetDefaultChange =
  | "narrows-inputs"
  | "narrows-outputs"
  | "adds-dependencies"
  | "replaces-dependsOn"
  | "replaces-inputs"
  | "replaces-outputs"
  | "turns-on-cache";

type TargetDefaultFinding = {
  change: TargetDefaultChange;
  severity: "error" | "warning";
  key: string;
  elements?: number[];
  target: string;
  executor: string;
  project: string;
  manifest: string;
  added?: unknown[];
  missing?: string[];
};
type UnattributedChange = { target: string; project: string; manifest: string; fields: string[] };
type OtherLayerLoss = {
  target: string;
  project: string;
  manifest: string;
  root: string;
  lost: Partial<Record<ListField, unknown[]>>;
  leavesOut?: Partial<Record<"inputs" | "outputs", unknown[]>>;
  missing?: string[];
  namedInputs?: { name: string; definition: unknown; lost: unknown[]; leavesOut: unknown[] }[];
};
export interface PlacedWarning extends TargetWarning {
  project: string;
}
type TargetMeaning = { target: TargetConfiguration; named: Record<string, unknown[]> };
type Weakening = { lost: unknown[]; leavesOut: unknown[] };

export const targetDefaultsGuide =
  "https://github.com/convesoft/nx-rust/blob/main/nx-rust/docs/targets.mara.md#target-defaults-that-reach-rust-targets";
const otherPluginsGuide =
  "https://github.com/convesoft/nx-rust/blob/main/nx-rust/docs/targets.mara.md#other-plugins-that-reach-rust-targets";
// `DEFAULT_INPUTS` in Nx's task hasher, used when a target omits `inputs`.
const defaultInputs: unknown[] = [{ input: "default" }, { dependencies: true, input: "default" }];

// Rebuilds inferred targets through Nx's synthesis and merge across plausible source
// plugins (for `filter.plugin`) to attribute diffs to `targetDefaults`, project files, or other plugins.
// @mara implements REQ-TARGET-DEFAULT-GUARD
export async function findTargetDefaultChanges(
  graph: CargoGraph,
  context: CreateDependenciesContext,
  plugin: string | undefined,
  internals: () => TargetDefaultsInternals,
  edges: readonly RawProjectGraphDependency[],
) {
  const nxJson = context.nxJsonConfiguration ?? {};
  // Run even with empty `targetDefaults`: another plugin layer can narrow lists.
  const targetDefaults: Record<string, unknown> = isRecord(nxJson.targetDefaults)
    ? nxJson.targetDefaults
    : {};
  const byRoot = new Map(Object.values(context.projects).map((p) => [p.root, p]));
  const dependencyGraph: NxDependencyGraph = {
    nodes: Object.fromEntries(
      Object.entries(context.projects).map(([name, data]) => [name, { name, type: "lib", data }]),
    ),
  };
  const declared = nxNames(graph.projects, context.projects, byRoot);
  let nx: TargetDefaultsInternals | undefined;
  // A changed definition can affect a consumer even if its own inputs are unchanged.
  const changedNames = graph.projects.filter((project) => {
    const merged = byRoot.get(project.root);
    return (
      merged &&
      Object.keys(project.namedInputs).some(
        (key) => canonical(merged.namedInputs?.[key]) !== canonical(project.namedInputs[key]),
      )
    );
  });
  const consumers = new Set<string>();
  if (changedNames.length > 0) {
    const dependents = new Map<string, string[]>();
    for (const { source, target } of edges) pushMap(dependents, target, source);
    for (const { root } of changedNames) {
      const name = byRoot.get(root)?.name;
      if (name) consumers.add(name);
    }
    for (const dependency of consumers) {
      for (const consumer of dependents.get(dependency) ?? []) consumers.add(consumer);
    }
  }
  const pending: {
    inspect: boolean;
    project: CargoProject;
    merged: ProjectConfiguration;
    name: string;
    target: TargetConfiguration;
    cacheOn: boolean;
    lostEntries: Record<ListField, unknown[]>;
    added: unknown[];
  }[] = [];
  for (const project of graph.projects) {
    const merged = byRoot.get(project.root);
    if (merged?.name === undefined) continue;
    const consumesChangedInput = consumers.has(merged.name);
    const mergedNamed = namedInputsOf(nxJson, merged.namedInputs);
    const declaredNamed = namedInputsOf(nxJson, project.namedInputs);
    for (const [name, inferredTarget] of Object.entries(project.targets)) {
      const target = merged.targets?.[name];
      if (!target || !isInferred(inferredTarget) || target.executor !== inferredTarget.executor)
        continue;
      const inferred = declared(project, inferredTarget);
      const actual = { target, named: mergedNamed };
      const expected = { target: inferred, named: declaredNamed };
      const inputChange = weakening("inputs", actual, expected);
      const inspect =
        inputChange.leavesOut.length > 0 ||
        (changedNames.length > 0 &&
          (inputChange.lost.length > 0 ||
            target.inputs?.some((input) =>
              typeof input === "string"
                ? input.startsWith("^") && consumesChangedInput
                : "projects" in input ||
                  ("dependencies" in input && input.dependencies && consumesChangedInput),
            ) === true));
      const narrows =
        inspect ||
        inputChange.lost.length > 0 ||
        weakening("outputs", actual, expected).leavesOut.length > 0;
      const lostEntries = {
        dependsOn: lostFrom(inferred.dependsOn, target.dependsOn),
        inputs: lostFrom(inferred.inputs, target.inputs),
        outputs: lostFrom(inferred.outputs, target.outputs),
      };
      const cacheOn = inferred.cache !== true && target.cache === true;
      const undeclared = (target.dependsOn ?? []).filter(
        (e) => e !== spread && !includes(inferred.dependsOn, e),
      );
      const hasLost = Object.values(lostEntries).some((l) => l.length > 0);
      if (!cacheOn && !narrows && !hasLost && undeclared.length === 0) continue;
      const loaded = (nx ??= internals());
      const added = undeclared.filter((e) =>
        reachesOtherProjects(
          loaded.normaliseDependency(e, merged.name as string, dependencyGraph),
          merged.name as string,
        ),
      );
      if (!cacheOn && !narrows && !hasLost && added.length === 0) continue;
      pending.push({ inspect, project, merged, name, target, cacheOn, lostEntries, added });
    }
  }
  if (pending.length === 0 || nx === undefined) {
    return { findings: [] as TargetDefaultFinding[], unattributed: [] as UnattributedChange[] };
  }
  const projects = [...new Set([...pending.map(({ project }) => project), ...changedNames])];
  const { layers, rebuildFor } = await rebuildProjects(
    nx,
    projects,
    plugin,
    context,
    targetDefaults,
    {
      declared,
      asMerged: byRoot,
    },
  );
  const baseline = new Map(projects.map(({ root }) => [root, rebuildFor(root).without]));
  // A deliberate named input override in project.json or package.json is part of both plans.
  const changedByPlugin = changedNames.some(
    ({ root }) =>
      canonical(baseline.get(root)?.namedInputs) !== canonical(byRoot.get(root)?.namedInputs),
  );
  const losses = await missingInputs(
    context,
    edges,
    pending.filter(({ inspect, merged, name, target }) => {
      if (!inspect) return false;
      if (changedNames.length === 0 || changedByPlugin) return true;
      const original = baseline.get(merged.root);
      return (
        canonical(original?.targets?.[name]?.inputs) !== canonical(target.inputs) ||
        canonical(original?.namedInputs) !== canonical(merged.namedInputs)
      );
    }),
    baseline,
  );
  const findings: TargetDefaultFinding[] = [];
  const unattributedList: UnattributedChange[] = [];
  const otherLayers: OtherLayerLoss[] = [];
  for (const { inspect, project, merged, name, target, cacheOn, lostEntries, added } of pending) {
    const { without: withoutProject, sources: rebuiltSources } = rebuildFor(project.root);
    const without = withoutProject.targets?.[name] ?? {};
    const sources = rebuiltSources.map(({ rebuilt, byTarget }) => ({
      rebuilt,
      reproduced: reproducedFields(rebuilt, merged, name),
      entry: byTarget?.get(name),
    }));
    const reproducing = (field: CheckedField) =>
      sources.filter(({ reproduced }) => reproduced.has(field));
    const mayApply = mayApplyElements(layers.mayApply, project.root, name, targetDefaults);
    const explaining = explainingElements(mayApply);
    const addFinding = (
      change: TargetDefaultChange,
      by: AppliedEntry | undefined,
      extra?: Partial<TargetDefaultFinding>,
    ) => {
      if (by !== undefined) {
        findings.push({
          change,
          severity: change === "adds-dependencies" ? "warning" : "error",
          key: by.key,
          ...(by.indices === undefined ? {} : { elements: by.indices }),
          target: name,
          executor: target.executor as string,
          project: merged.name as string,
          manifest: project.manifest,
          ...extra,
        });
      }
    };
    const unattributed = new Set<CheckedField>();
    const blamed = new Set<CheckedField>();
    // Diffs present in `without` come from project.json/package.json and are allowed.
    // Otherwise blame matching source rebuilds, or any applicable element that would cause it.
    const attribute = (field: CheckedField, change: TargetDefaultChange, fromDefaults: boolean) => {
      if (!fromDefaults) return;
      const entries = byKey(reproducing(field).flatMap(({ entry }) => entry ?? []));
      const by = entries.length > 0 ? entries : (explaining.get(field) ?? []);
      for (const entry of by) {
        addFinding(change, entry);
        blamed.add(field);
      }
      if (by.length === 0 && field === "cache") unattributed.add(field);
    };
    for (const [field, change] of [
      ["dependsOn", "replaces-dependsOn"],
      ["inputs", "replaces-inputs"],
      ["outputs", "replaces-outputs"],
    ] as const) {
      if (lostEntries[field].length > 0) {
        attribute(
          field,
          change,
          lostEntries[field].some((lost) => includes(without[field], lost)),
        );
      }
    }
    if (cacheOn) attribute("cache", "turns-on-cache", without.cache !== true);
    // Judge each unblamed list by meaning against each rebuild; if none explains it,
    // another plugin layer narrowed it.
    const mergedNamed = namedInputsOf(nxJson, merged.namedInputs);
    const loss: Omit<OtherLayerLoss, "target" | "project" | "manifest" | "root"> = { lost: {} };
    for (const field of listFields) {
      if (blamed.has(field)) continue;
      const checkExclusions =
        field === "outputs" &&
        target.outputs?.some((o) => o.startsWith("!")) &&
        !lostFrom(without.outputs, target.outputs).length;
      if ((field === "inputs" && inspect) || checkExclusions) {
        const missing =
          field === "inputs"
            ? losses.get(`${merged.name}:${name}`)
            : excludedOutputs(context.workspaceRoot, merged, name, without, target);
        if (!missing?.length) continue;

        // Only blame defaults for exclusions they introduce beyond the project's own files.
        const before = {
          target: without,
          named: namedInputsOf(nxJson, withoutProject.namedInputs),
        };
        const addedExclusions = weakening(field, { target, named: mergedNamed }, before).leavesOut;
        const entries = byKey(
          sources.flatMap(({ entry, rebuilt }) => {
            if (!entry || !addedExclusions.length) return [];
            const after = {
              target: rebuilt.targets?.[name] ?? {},
              named: namedInputsOf(nxJson, rebuilt.namedInputs),
            };
            const exclusions = weakening(field, after, before).leavesOut;
            return addedExclusions.every((e) => includes(exclusions, e)) ? [entry] : [];
          }),
        );
        if (entries.length > 0) {
          for (const entry of entries) {
            addFinding(field === "inputs" ? "narrows-inputs" : "narrows-outputs", entry, {
              added: lostFrom(target[field], without[field]),
              missing: missing.slice(0, 3),
            });
          }
          continue;
        }
        loss.missing = [...(loss.missing ?? []), ...missing];
      }
      const options = sources.map(({ rebuilt }) => {
        const expected = {
          target: rebuilt.targets?.[name] ?? {},
          named: namedInputsOf(nxJson, rebuilt.namedInputs),
        };
        return { expected, weakened: weakening(field, { target, named: mergedNamed }, expected) };
      });
      if (options.some(({ weakened: w }) => w.lost.length === 0 && w.leavesOut.length === 0))
        continue;
      const [least] = [...options].sort(
        (a, b) =>
          a.weakened.lost.length +
          a.weakened.leavesOut.length -
          (b.weakened.lost.length + b.weakened.leavesOut.length),
      );
      describeWeakening(
        field,
        { target, named: mergedNamed },
        least.expected,
        least.weakened,
        loss,
      );
    }
    if (added.length > 0) {
      const fromEntries = added.filter((d) => !includes(without.dependsOn, d));
      const matched = reproducing("dependsOn");
      if (matched.length > 0) {
        for (const by of fromEntries.length > 0
          ? byKey(matched.flatMap(({ entry }) => entry ?? []))
          : []) {
          addFinding("adds-dependencies", by, { added: fromEntries });
        }
      } else {
        const adding = addingElements(
          mayApply,
          fromEntries,
          project.targets[name]?.dependsOn !== undefined,
        );
        for (const { by, dependencies } of adding)
          addFinding("adds-dependencies", by, { added: dependencies });
        const explained = adding.flatMap(({ dependencies }) => dependencies);
        // A renamed reference shows as one lost + one added; lost dependsOn already errors.
        if (loss.lost.dependsOn === undefined && fromEntries.some((d) => !includes(explained, d))) {
          unattributed.add("dependsOn");
        }
      }
    }
    if (
      loss.missing !== undefined ||
      Object.keys(loss.lost).length > 0 ||
      Object.keys(loss.leavesOut ?? {}).length > 0 ||
      (loss.namedInputs ?? []).length > 0
    ) {
      otherLayers.push({
        target: name,
        project: merged.name as string,
        manifest: project.manifest,
        root: project.root,
        ...loss,
      });
    }
    if (unattributed.size > 0) {
      unattributedList.push({
        target: name,
        project: merged.name as string,
        manifest: project.manifest,
        fields: checkedFields.filter((f) => unattributed.has(f)),
      });
    }
  }
  return {
    findings,
    unattributed: unattributedList,
    otherLayers,
    laterPlugins: laterPlugins(nxJson, context.workspaceRoot),
  };
}

export async function failOnTargetDefaults(
  graph: CargoGraph,
  context: CreateDependenciesContext,
  plugin: unknown,
  edges: readonly RawProjectGraphDependency[],
): Promise<PlacedWarning[]> {
  let internals: TargetDefaultsInternals | undefined;
  const changes = await findTargetDefaultChanges(
    graph,
    context,
    pluginEntryName(plugin),
    () => (internals ??= loadTargetDefaultsInternals(context.workspaceRoot)),
    edges,
  );
  const report = describeTargetDefaultChanges(changes.findings, changes.unattributed, changes);
  for (const warning of report.warnings) console.warn(warning);
  if (report.error !== undefined) throw new Error(report.error);
  return report.placed;
}

// Rebuilds `targetDefaults` `dependsOn` additions during `createNodes` so each
// project's warnings digest invalidates cache before `createDependencies` runs.
// @mara implements REQ-TARGET-DEFAULT-GUARD
export async function targetDefaultCauses(
  projects: readonly CargoProject[],
  nxJson: NxJsonConfiguration | undefined,
  workspaceRoot: string,
  entryIndex: number | undefined,
  loadInternals: () => TargetDefaultsInternals = () => loadTargetDefaultsInternals(workspaceRoot),
): Promise<Map<string, string[]>> {
  const causes = new Map<string, string[]>();
  const targetDefaults: unknown = nxJson?.targetDefaults;
  if (
    projects.length === 0 ||
    !isRecord(targetDefaults) ||
    !Object.values(targetDefaults).some(setsDependsOn)
  ) {
    return causes;
  }
  let nx: TargetDefaultsInternals;
  try {
    nx = loadInternals();
  } catch {
    return causes;
  }
  const files = declarationFiles(
    projects.map(({ root }) => root),
    (file) => existsSync(join(workspaceRoot, file)),
  );
  const context: TargetDefaultsContext = {
    projects: {},
    nxJsonConfiguration: nxJson ?? {},
    workspaceRoot,
    fileMap: { projectFileMap: {}, nonProjectFiles: [] },
  };
  const { rebuildFor } = await rebuildProjects(
    nx,
    projects,
    pluginEntryNameIn(nxJson, workspaceRoot, entryIndex),
    context,
    targetDefaults,
    { files },
  );
  for (const project of projects) {
    const { without: withoutDefaults, sources } = rebuildFor(project.root);
    const [primary] = sources;
    const names = [
      project.name,
      ...(primary.rebuilt.name === undefined ? [] : [primary.rebuilt.name]),
    ];
    const lines = new Set<string>();
    for (const [name, inferred] of Object.entries(project.targets).sort(([a], [b]) =>
      compareText(a, b),
    )) {
      if (!isInferred(inferred)) continue;
      for (const { rebuilt, byTarget } of sources) {
        const target = rebuilt.targets?.[name];
        const entry = byTarget?.get(name);
        if (!target || target.executor !== inferred.executor || !entry) continue;
        const added = (target.dependsOn ?? []).filter(
          (d) =>
            d !== spread &&
            !includes(withoutDefaults.targets?.[name]?.dependsOn, d) &&
            !reachesOnlyOwnTasks(d, names),
        );
        if (added.length > 0) {
          lines.add(
            canonical({ target: name, key: entry.key, elements: entry.indices ?? null, added }),
          );
        }
      }
      const target = primary.rebuilt.targets?.[name];
      if (!target || target.executor !== inferred.executor) continue;
      for (const cause of undecidedCauses(
        targetDefaults,
        name,
        inferred.executor,
        primary.byTarget?.get(name),
        names,
        nx,
      )) {
        lines.add(canonical({ target: name, ...cause }));
      }
    }
    if (lines.size > 0) causes.set(project.root, [...lines]);
  }
  return causes;
}

// Tag-filtered elements cannot be decided during `createNodes` because another
// plugin may add the tag; err towards invalidation rather than stale cache hits.
function undecidedCauses(
  targetDefaults: Record<string, unknown>,
  target: string,
  executor: string | undefined,
  applied: AppliedEntry | undefined,
  names: readonly string[],
  nx: TargetDefaultsInternals,
) {
  const causes: { key: string; elements: number[] | null; added: unknown[] }[] = [];
  for (const [key, value] of Object.entries(targetDefaults)) {
    if (!nx.keyMayApply(key, target, executor)) continue;
    const elements: [unknown, number | undefined][] = Array.isArray(value)
      ? value.map((el, i) => [el, i])
      : [[value, undefined]];
    for (const [el, i] of elements) {
      if (!isRecord(el) || !namesTag(el.filter)) continue;
      const appliedAlready =
        applied?.key === key &&
        (i === undefined ? applied.indices === undefined : applied.indices?.includes(i));
      const added = (Array.isArray(el.dependsOn) ? el.dependsOn : []).filter(
        (d) => d !== spread && !reachesOnlyOwnTasks(d, names),
      );
      if (!appliedAlready && added.length > 0)
        causes.push({ key, elements: i === undefined ? null : [i], added });
    }
  }
  return causes;
}

const namesTag = (filter: unknown): boolean =>
  isRecord(filter) &&
  filter.projects !== undefined &&
  (Array.isArray(filter.projects) ? filter.projects : [filter.projects]).some(
    (p) => typeof p === "string" && /^!?tag:/.test(p),
  );

const setsDependsOn = (value: unknown): boolean =>
  (Array.isArray(value) ? value : [value]).some((el) => isRecord(el) && "dependsOn" in el);

function reachesOnlyOwnTasks(dep: unknown, names: readonly string[]): boolean {
  if (typeof dep === "string") {
    if (dep.startsWith("^")) return false;
    const colon = dep.indexOf(":");
    return colon === -1 || names.includes(dep.slice(0, colon));
  }
  if (!isRecord(dep) || dep.dependencies === true) return false;
  if (dep.projects === undefined) return true;
  const listed = typeof dep.projects === "string" ? [dep.projects] : dep.projects;
  return (
    Array.isArray(listed) &&
    listed.every((n) => n === "self" || (typeof n === "string" && names.includes(n)))
  );
}

// Keys before an object-level `"..."` are skipped because Nx keeps the underlying value.
function beforeObjectSpread(element: Record<string, unknown>, field: string): boolean {
  const keys = Object.keys(element);
  const spreadAt = keys.indexOf(spread);
  return spreadAt !== -1 && keys.indexOf(field) < spreadAt;
}

function explainingElements(elements: readonly [AppliedEntry, Record<string, unknown>][]) {
  const explaining = new Map<CheckedField, AppliedEntry[]>();
  for (const [by, element] of elements) {
    for (const field of checkedFields) {
      const value = element[field];
      const makes =
        field === "cache"
          ? value === true
          : value !== undefined &&
            !(Array.isArray(value) ? value.includes(spread) : isRecord(value) && spread in value);
      if (makes && !beforeObjectSpread(element, field)) {
        explaining.set(field, byKey([...(explaining.get(field) ?? []), by]));
      }
    }
  }
  return explaining;
}

function addingElements(
  elements: readonly [AppliedEntry, Record<string, unknown>][],
  dependencies: readonly unknown[],
  declaresDependsOn: boolean,
) {
  const adding = new Map<string, { by: AppliedEntry; dependencies: unknown[] }>();
  for (const [by, element] of elements) {
    const listed: unknown = element.dependsOn;
    if (!Array.isArray(listed) || (declaresDependsOn && beforeObjectSpread(element, "dependsOn")))
      continue;
    const added = dependencies.filter((d) => includes(listed, d));
    if (added.length === 0) continue;
    const same = adding.get(by.key);
    adding.set(by.key, {
      by: byKey([...(same ? [same.by] : []), by])[0],
      dependencies: dependencies.filter(
        (d) => includes(added, d) || includes(same?.dependencies, d),
      ),
    });
  }
  return [...adding.values()];
}

function mayApplyElements(
  results: readonly TargetDefaultsResults[],
  root: string,
  name: string,
  targetDefaults: Record<string, unknown>,
): [AppliedEntry, Record<string, unknown>][] {
  const elements = new Map<string, Record<string, unknown>>();
  for (const result of results) {
    for (const [, file, synthetic] of result) {
      const el: unknown = synthetic.projects?.[root]?.targets?.[name];
      if (isRecord(el)) elements.set(file, el);
    }
  }
  return [...elements].flatMap(([file, el]): [AppliedEntry, Record<string, unknown>][] => {
    const by = appliedEntry(file, targetDefaults);
    return by === undefined ? [] : [[by, el]];
  });
}

// Returns empty when rebuilt name or tags diverge from merged, since filters depend on them.
function reproducedFields(
  rebuilt: NxRootMapProject,
  merged: ProjectConfiguration,
  name: string,
): Set<CheckedField> {
  const ours = rebuilt.targets?.[name] ?? {};
  const theirs = merged.targets?.[name] ?? {};
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
  const sorted = (tags: string[] | undefined) => [...new Set(tags ?? [])].sort(compareText);
  if (
    (rebuilt.name !== undefined && rebuilt.name !== merged.name) ||
    !same(sorted(rebuilt.tags), sorted(merged.tags))
  ) {
    return new Set();
  }
  return new Set(
    checkedFields.filter((f) =>
      f === "cache"
        ? (ours.cache === true) === (theirs.cache === true)
        : same(ours[f] ?? [], theirs[f] ?? []),
    ),
  );
}

const lostFrom = (
  inferred: readonly unknown[] | undefined,
  merged: readonly unknown[] | undefined,
): unknown[] => {
  const present = new Set((merged ?? []).map(canonical));
  return (inferred ?? []).filter((e) => !present.has(canonical(e)));
};

const reachesOtherProjects = (dep: NxNormalisedDependency, project: string): boolean =>
  dep.projects !== undefined ? dep.projects.some((n) => n !== project) : dep.dependencies === true;

// Mirrors `getNamedInputs` in `nx/src/hasher/task-hasher.js`: built-in `default`,
// then `nx.json`, then the project's own definitions.
function namedInputsOf(nxJson: NxJsonConfiguration, project: Record<string, unknown> | undefined) {
  const named: Record<string, unknown[]> = { default: [{ fileset: "{projectRoot}/**/*" }] };
  for (const defs of [nxJson.namedInputs, project]) {
    for (const [name, def] of Object.entries(isRecord(defs) ? defs : {})) {
      if (Array.isArray(def)) named[name] = def;
    }
  }
  return named;
}

// Expands a project's own inputs as Nx's task hasher does, optionally collecting
// every named input read along the way (`seen`) while guarding against cycles.
function expandInputs(
  inputs: readonly unknown[],
  named: Record<string, unknown[]>,
  seen?: Set<string>,
  chain: readonly string[] = [],
): unknown[] {
  const expanded: unknown[] = [];
  for (const input of inputs) {
    const name =
      typeof input === "string" && !input.startsWith("^")
        ? input
        : isRecord(input) &&
            typeof input.input === "string" &&
            (input.dependencies === undefined || input.dependencies === false) &&
            input.projects === undefined &&
            input.fileset === undefined
          ? input.input
          : undefined;
    if (name !== undefined && named[name] !== undefined) {
      seen?.add(name);
      expanded.push(
        ...(chain.includes(name)
          ? [input]
          : expandInputs(named[name], named, seen, [...chain, name])),
      );
    } else {
      expanded.push(
        typeof input === "string" && !input.startsWith("^") ? { fileset: input } : input,
      );
    }
  }
  return expanded;
}

function leavesOut(field: "inputs" | "outputs", entry: unknown): boolean {
  if (field === "outputs") return typeof entry === "string" && entry.startsWith("!");
  if (typeof entry === "string") return entry.startsWith("^!");
  return isRecord(entry) && typeof entry.fileset === "string" && entry.fileset.startsWith("!");
}

// Added non-negated entries only widen; missing expected entries or added `!` patterns weaken.
function weakening(field: ListField, merged: TargetMeaning, expected: TargetMeaning): Weakening {
  const list = (m: TargetMeaning): unknown[] =>
    field === "inputs"
      ? expandInputs(m.target.inputs ?? defaultInputs, m.named)
      : (m.target[field] ?? []);
  const mergedList = list(merged);
  const expectedList = list(expected);
  const inMerged = new Set(mergedList.map(canonical));
  const inExpected = new Set(expectedList.map(canonical));
  return {
    lost: expectedList.filter((e) => !inMerged.has(canonical(e))),
    leavesOut:
      field === "dependsOn"
        ? []
        : mergedList.filter((e) => leavesOut(field, e) && !inExpected.has(canonical(e))),
  };
}

function describeWeakening(
  field: ListField,
  merged: TargetMeaning,
  expected: TargetMeaning,
  whole: Weakening,
  loss: Omit<OtherLayerLoss, "target" | "project" | "manifest" | "root">,
): void {
  if (field !== "inputs") {
    if (whole.lost.length > 0) loss.lost[field] = whole.lost;
    if (field === "outputs" && whole.leavesOut.length > 0)
      loss.leavesOut = { ...loss.leavesOut, outputs: whole.leavesOut };
    return;
  }
  const mergedTop = merged.target.inputs ?? defaultInputs;
  const expectedTop = expected.target.inputs ?? defaultInputs;
  const readNames = new Set<string>();
  const mergedAll = new Set(expandInputs(mergedTop, merged.named, readNames).map(canonical));
  const expectedAll = new Set(expandInputs(expectedTop, expected.named, readNames).map(canonical));
  const writtenMerged = new Set(mergedTop.map(canonical));
  const writtenExpected = new Set(expectedTop.map(canonical));
  const lost = expectedTop.filter(
    (e) =>
      !writtenMerged.has(canonical(e)) &&
      expandInputs([e], expected.named).some((p) => !mergedAll.has(canonical(p))),
  );
  const added = mergedTop.filter(
    (e) =>
      !writtenExpected.has(canonical(e)) &&
      expandInputs([e], merged.named).some(
        (p) => leavesOut("inputs", p) && !expectedAll.has(canonical(p)),
      ),
  );
  const redefined: NonNullable<OtherLayerLoss["namedInputs"]> = [];
  for (const name of readNames) {
    if (canonical(merged.named[name]) === canonical(expected.named[name])) continue;
    const meaning = (named: Record<string, unknown[]>): TargetMeaning => ({
      target: { inputs: (named[name] ?? []) as TargetConfiguration["inputs"] },
      named,
    });
    const part = weakening("inputs", meaning(merged.named), meaning(expected.named));
    if (part.lost.length > 0 || part.leavesOut.length > 0) {
      redefined.push({ name, definition: merged.named[name] ?? null, ...part });
    }
  }
  if (lost.length > 0) loss.lost.inputs = lost;
  if (added.length > 0) loss.leavesOut = { ...loss.leavesOut, inputs: added };
  if (redefined.length > 0) loss.namedInputs = [...(loss.namedInputs ?? []), ...redefined];
  if (lost.length === 0 && added.length === 0 && redefined.length === 0) {
    loss.lost.inputs = whole.lost;
    if (whole.leavesOut.length > 0) loss.leavesOut = { ...loss.leavesOut, inputs: whole.leavesOut };
  }
}

// Rewrites project references in declared `dependsOn`/`inputs` to the final merged
// project names where Nx's rename is unambiguous; ambiguous references stay as written.
function nxNames(
  projects: readonly CargoProject[],
  merged: Record<string, ProjectConfiguration>,
  byRoot: ReadonlyMap<string, ProjectConfiguration>,
): (project: CargoProject, target: TargetConfiguration) => TargetConfiguration {
  const finalNames = new Map<string, string>();
  for (const p of projects) {
    const name = byRoot.get(p.root)?.name;
    if (name !== undefined) finalNames.set(p.name, name);
  }
  if ([...finalNames].every(([name, final]) => name === final)) return (_p, target) => target;
  const projectNames = new Set([...Object.keys(merged), ...finalNames.keys()]);
  const renamed = (n: string) => finalNames.get(n) ?? n;
  const withProjects = (ref: unknown, kept: readonly string[]): unknown => {
    if (!isRecord(ref) || !("projects" in ref)) return ref;
    const { projects: p } = ref;
    if (typeof p === "string") return kept.includes(p) ? ref : { ...ref, projects: renamed(p) };
    return Array.isArray(p)
      ? {
          ...ref,
          projects: p.map((n) => (typeof n === "string" && !isGlobPattern(n) ? renamed(n) : n)),
        }
      : ref;
  };
  return (project, target) => {
    const ownTargets = new Set([
      ...Object.keys(project.targets),
      ...Object.keys(byRoot.get(project.root)?.targets ?? {}),
    ]);
    const projectTarget = (dep: string): string => {
      const colon = dep.indexOf(":");
      if (
        dep.startsWith("^") ||
        dep.includes('"') ||
        ownTargets.has(dep) ||
        colon <= 0 ||
        colon === dep.length - 1 ||
        dep.indexOf(":", colon + 1) !== -1 ||
        ownTargets.has(dep.slice(0, colon)) ||
        projectNames.has(dep)
      ) {
        return dep;
      }
      const final = finalNames.get(dep.slice(0, colon));
      return final === undefined ? dep : `${final}${dep.slice(colon)}`;
    };
    return {
      ...target,
      ...(target.dependsOn && {
        dependsOn: target.dependsOn.map((d) =>
          typeof d === "string"
            ? projectTarget(d)
            : (withProjects(d, ["*", "self", "dependencies"]) as typeof d),
        ),
      }),
      ...(target.inputs && {
        inputs: target.inputs.map((i) => withProjects(i, ["self", "dependencies"]) as typeof i),
      }),
    };
  };
}

export const entryName = ({ key, indices }: AppliedEntry): string =>
  `the targetDefaults entry "${key}" in nx.json${elements(indices)}`;

export function describeTargetDefaultChanges(
  findings: readonly TargetDefaultFinding[],
  unattributed: readonly UnattributedChange[] = [],
  others: { otherLayers?: OtherLayerLoss[]; laterPlugins?: string[] } = {},
) {
  const byEntry = groupBy(findings, (f) => JSON.stringify([f.severity, f.key, f.elements ?? null]));
  const groups = (severity: TargetDefaultFinding["severity"]) =>
    [...byEntry.values()]
      .filter(([first]) => first.severity === severity)
      .sort(([a], [b]) => compareText(a.key, b.key));
  const errors = [
    ...groups("error").map(paragraph),
    ...((others.otherLayers ?? []).length > 0
      ? [otherLayersParagraph(others.otherLayers ?? [], others.laterPlugins ?? [])]
      : []),
  ];
  const warnings = groups("warning").map((group) => ({ warning: paragraph(group), group }));
  const placed: PlacedWarning[] = [
    ...warnings.flatMap(({ warning, group }) =>
      [...groupBy(group, ({ project, target }) => `${project}\0${target}`).values()].map(
        ([{ project, target }]) => ({ project, target, warning }),
      ),
    ),
    ...unattributed.map((c) => ({
      project: c.project,
      target: c.target,
      warning: unattributedWarning(c),
    })),
  ];
  return {
    warnings: [...warnings.map(({ warning }) => warning), ...unattributed.map(unattributedWarning)],
    placed,
    ...(errors.length === 0 ? {} : { error: errors.join("\n\n") }),
  };
}

function otherLayersParagraph(losses: readonly OtherLayerLoss[], later: string[]): string {
  const sorted = [...losses].sort(
    (a, b) => compareText(a.project, b.project) || compareText(a.target, b.target),
  );
  const some = (entries: readonly unknown[]) => {
    const shown = entries
      .slice(0, 3)
      .map((e) =>
        JSON.stringify(
          isRecord(e) && Object.keys(e).length === 1 && typeof e.fileset === "string"
            ? e.fileset
            : e,
        ),
      );
    const more = entries.length - shown.length;
    return formatList(more > 0 ? [...shown, `${more} more`] : shown);
  };
  const lines: string[] = [];
  for (const { target, project, manifest, lost, leavesOut: excl, namedInputs, missing } of sorted) {
    const subject = `"${target}" of ${project} (${manifest})`;
    if (missing) lines.push(`  - ${subject} no longer covers ${some(missing)}.`);
    for (const field of listFields) {
      const entries = lost[field] ?? [];
      if (entries.length > 0) {
        lines.push(
          `  - ${subject} lacks entries of its "${field}" that nx-rust declares: ${some(entries)}.`,
        );
      }
    }
    for (const field of ["inputs", "outputs"] as const) {
      const entries = excl?.[field] ?? [];
      if (entries.length > 0) {
        lines.push(
          `  - ${subject} has entries of its "${field}" that leave files out: ${some(entries)}.`,
        );
      }
    }
    for (const { name, definition, lost: dropped, leavesOut: excluded } of namedInputs ?? []) {
      const effects = [
        ...(dropped.length > 0 ? [`lacks ${some(dropped)}`] : []),
        ...(excluded.length > 0 ? [`leaves files out with ${some(excluded)}`] : []),
      ];
      lines.push(
        `  - ${subject} reads the named input "${name}", which another layer defines for ${project} as ${JSON.stringify(definition)}, so that it ${effects.join(" and ")}.`,
      );
    }
  }
  const [first] = sorted;
  const folder = (file: string) => (first.root === "." ? file : `${first.root}/${file}`);
  const field =
    listFields.find(
      (n) =>
        (first.lost[n] ?? []).length > 0 ||
        (n !== "dependsOn" && (first.leavesOut?.[n] ?? []).length > 0),
    ) ?? "inputs";
  const namesProjects = sorted.some(({ lost }) =>
    Object.entries(lost).some(([f, entries]) =>
      (entries ?? []).some((e) => namesProject(e, f === "dependsOn")),
    ),
  );
  const fixes = [
    ...(later.length > 0
      ? [
          `Keep the plugin away from these projects with an "exclude" on its entry in nx.json, as in { "plugin": ${JSON.stringify(later[0])}, "exclude": [${JSON.stringify(folder("**"))}] }.`,
        ]
      : []),
    `Where the plugin is yours, have it keep nx-rust's entries with "..." at the head of each list that it gives these targets, as in "${field}": ["...", <its entries>], and give these projects no negated pattern or named input of its own.`,
    `If the change is intended, write it into the project.json in the project's folder, such as ${folder("project.json")}: nx-rust takes that file, and a package.json there, as the project's own statement.`,
    ...(namesProjects
      ? [
          "Where a lost entry names a project, a project.json or package.json that renames that project makes Nx write the project's final name into the reference: name the project in the Cargo metadata as `nx show projects` lists it.",
        ]
      : []),
  ];
  return [
    "Another plugin takes away or narrows what nx-rust declares for targets that it infers, and neither a targetDefaults entry in nx.json nor the projects' own project.json or package.json does it:",
    ...lines,
    "Nx could then restore a result that running the task would not give: the cache key and nx affected miss what the task reads, a cache hit leaves out files that it writes, or the task runs without a task that it needs.",
    later.length > 0
      ? `nx.json lists these plugins after nx-rust, whose targets Nx merges over nx-rust's: ${formatList(later.map((n) => JSON.stringify(n)))}.`
      : "nx.json lists no plugin after nx-rust.",
    `To keep what nx-rust declares (${otherPluginsGuide}), do one of these:`,
    ...fixes.map((fix) => `  - ${fix}`),
    `Run \`nx show target ${first.project}:${first.target} --json\` and look under "sourceMap" for the plugin behind each of these fields.`,
  ].join("\n");
}

function namesProject(entry: unknown, dependsOn: boolean): boolean {
  if (typeof entry === "string") return dependsOn && !entry.startsWith("^") && entry.includes(":");
  if (!isRecord(entry)) return false;
  return (Array.isArray(entry.projects) ? entry.projects : [entry.projects]).some(
    (n) =>
      typeof n === "string" &&
      !["*", "self", "dependencies"].includes(n) &&
      !n.includes(":") &&
      !isGlobPattern(n),
  );
}

const unattributedWarning = ({ target, project, manifest, fields }: UnattributedChange): string =>
  [
    `The target "${target}" of the Rust project ${project} (${manifest}) differs from what nx-rust infers in ${formatList(fields.map((f) => `"${f}"`))}, and nx-rust cannot tell which configuration changed it: it sees the targetDefaults of nx.json and the project's own project.json and package.json, but not, for example, another plugin listed in nx.json.`,
    `Run \`nx show target ${project}:${target} --json\` and look under "sourceMap" for the file and entry behind each of these fields. If it is a targetDefaults entry, narrow it as ${targetDefaultsGuide} shows.`,
  ].join("\n");

const changeOrder: readonly TargetDefaultChange[] = [
  "turns-on-cache",
  "replaces-inputs",
  "replaces-outputs",
  "narrows-inputs",
  "narrows-outputs",
  "replaces-dependsOn",
  "adds-dependencies",
];
const fieldOf: Record<TargetDefaultChange, string> = {
  "adds-dependencies": "dependsOn",
  "replaces-dependsOn": "dependsOn",
  "narrows-inputs": "inputs",
  "narrows-outputs": "outputs",
  "replaces-inputs": "inputs",
  "replaces-outputs": "outputs",
  "turns-on-cache": "cache",
};
const changeDescription: Record<TargetDefaultChange, (targets: string, added: string) => string> = {
  "turns-on-cache": (t) =>
    `It turns on caching for ${t}, which nx-rust leaves uncached: Nx could restore a result where running the task would give another one.`,
  "narrows-inputs": (t, patterns) =>
    `Adding ${patterns} to the inputs of ${t} removes files from the cache key.`,
  "narrows-outputs": (t, patterns) =>
    `Adding ${patterns} to the outputs of ${t} prevents a cache hit from restoring declared files.`,
  "replaces-inputs": (t) =>
    `It replaces the inputs that nx-rust declares for ${t}, so that the cache key and nx affected miss files or settings that the task depends on.`,
  "replaces-outputs": (t) =>
    `It replaces the outputs that nx-rust declares for ${t}, so that a cache hit would not restore files that the task writes.`,
  "replaces-dependsOn": (t) =>
    `It replaces the dependsOn that nx-rust declares for ${t}, so that the task no longer depends on a task that it needs: the lockfile task, whose output its cache key reads, or, for a test, the build of each crate whose executables its cargo test replaces.`,
  "adds-dependencies": (t, added) =>
    `It adds ${added} to the dependsOn of ${t}, so that the task waits for tasks of other projects. Cargo builds what a crate depends on itself, so these only queue more cargo processes behind its build lock.`,
};

function paragraph(findings: TargetDefaultFinding[]): string {
  const [{ key, elements: indices }] = findings;
  const lines: string[] = [];
  for (const change of changeOrder) {
    const byTargets = groupBy(
      groupBy(
        findings.filter((f) => f.change === change),
        (f) => `${f.project}\0${f.manifest}`,
      ).values(),
      (ofProject) =>
        JSON.stringify(
          [...new Set(ofProject.map(({ target }) => target))]
            .sort(compareText)
            .concat(ofProject.flatMap(({ added }) => (added ?? []).map((v) => JSON.stringify(v)))),
        ),
    );
    for (const group of byTargets.values()) {
      const targets = [...new Set(group.flat().map(({ target }) => `"${target}"`))].sort(
        compareText,
      );
      const projects = group
        .map(([{ project, manifest }]) => `${project} (${manifest})`)
        .sort(compareText);
      const added = [
        ...new Set(
          group.flat().flatMap(({ added }) => (added ?? []).map((v) => JSON.stringify(v))),
        ),
      ];
      const missing = [...new Set(group.flat().flatMap((f) => f.missing ?? []))];
      const examples = missing.length
        ? ` Affected files include ${formatList(missing.slice(0, 3).map((file) => JSON.stringify(file)))}.`
        : "";
      lines.push(
        `  - ${changeDescription[change](formatList(targets), formatList(added))}${examples} In ${formatList(projects)}.`,
      );
    }
  }
  const changes = new Set(findings.map(({ change }) => change));
  const fields = [...new Set(changeOrder.filter((c) => changes.has(c)).map((c) => fieldOf[c]))];
  const replaced = [...changes].filter((c) => c.startsWith("replaces-")).map((c) => fieldOf[c]);
  const executors = [...new Set(findings.map(({ executor }) => executor))].sort(compareText);
  const fixes =
    executors.length === 1 && key === executors[0]
      ? [
          `Remove ${formatList(fields.map((f) => `"${f}"`))} from the entry. It is keyed by the executor of nx-rust's targets, so it reaches only those.`,
          `Give the entry a "filter" on "projects" that leaves these projects out, which needs the entry written as a list: "${key}": [{ "filter": { "projects": [...] }, ... }].`,
        ]
      : [
          `Give the entry a "filter" that leaves these projects out, which needs the entry written as a list: "${key}": [{ "filter": { "projects": ["!tag:lang:rust"] }, ... }] where the crates carry the tag lang:rust, or a filter on the "executor" of the targets the entry is meant for.`,
          `Add an empty entry keyed by the executor of these targets, ${formatList(executors.map((e) => `"${e}": {}`))}. Nx chooses an entry keyed by a target's executor before one keyed by its name.`,
        ];
  if ([...changes].some((c) => c.startsWith("narrows-"))) {
    fixes.push(
      'Remove the exclusion, including any in a named input. Keeping the original entries with "..." still applies the exclusion.',
    );
  }
  if (replaced.length > 0) {
    fixes.push(
      `Keep what nx-rust declares by putting "..." into the entry's ${formatList(replaced.map((f) => `"${f}"`))} list, as in ["...", <your entries>].`,
    );
  }
  return [
    `The targetDefaults entry "${key}" in nx.json${elements(indices)} changes targets that nx-rust infers:`,
    ...lines,
    `To narrow the entry (${targetDefaultsGuide}), do one of these:`,
    ...fixes.map((fix) => `  - ${fix}`),
  ].join("\n");
}

function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) pushMap(groups, key(item), item);
  return groups;
}

const elements = (indices: number[] | undefined): string =>
  indices === undefined
    ? ""
    : ` (its element${indices.length === 1 ? "" : "s"} ${formatList(indices.map(String))})`;
