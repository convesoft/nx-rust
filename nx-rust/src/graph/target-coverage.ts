import type {
  CreateDependenciesContext,
  ProjectConfiguration,
  ProjectGraph,
  RawProjectGraphDependency,
  TargetConfiguration,
} from "@nx/devkit";
import { isAbsolute, resolve as absolutePath } from "node:path";
import { compareText, messageOf, pushMap } from "../common";
import {
  loadHashPlanInspector,
  loadNxNative,
  loadTargetOutputs,
  type NxRootMapProject,
} from "../compatibility/nx-bridge";

type Context = Pick<
  CreateDependenciesContext,
  "projects" | "workspaceRoot" | "nxJsonConfiguration" | "externalNodes"
>;

// Compare the same tasks on the same Cargo edges. Nx expands named inputs on
// the dependency that owns them, and keeps project and workspace globs separate.
// @mara implements REQ-TARGET-DEFAULT-GUARD
export async function missingInputs(
  context: Context,
  edges: readonly RawProjectGraphDependency[],
  checks: readonly { merged: ProjectConfiguration; name: string }[],
  baseline: ReadonlyMap<string, NxRootMapProject>,
): Promise<Map<string, string[]>> {
  const losses = new Map<string, string[]>();
  if (checks.length === 0) return losses;
  const byTarget = new Map<string, string[]>();
  const byProject = new Map<string, string[]>();
  for (const { merged, name } of checks) {
    if (merged.name === undefined) continue;
    pushMap(byTarget, name, merged.name);
    pushMap(byProject, merged.name, name);
  }
  const { workspaceRoot, nxJsonConfiguration, externalNodes } = context;
  // The native planner indexes every node, including leaves with no dependencies.
  const dependencies: ProjectGraph["dependencies"] = Object.fromEntries(
    Object.keys(context.projects).map((name) => [name, []]),
  );
  for (const { source, target, type } of edges) dependencies[source].push({ source, target, type });
  async function plans(before: boolean) {
    const nodes: ProjectGraph["nodes"] = {};
    for (const [name, project] of Object.entries(context.projects)) {
      const expected = before ? baseline.get(project.root) : undefined;
      // Only the checked targets need task nodes. Keep project roots and named
      // inputs on all nodes so Nx can expand dependency and project inputs.
      const targets: Record<string, TargetConfiguration> = {};
      for (const target of byProject.get(name) ?? []) {
        const config = expected?.targets?.[target] ?? project.targets?.[target];
        if (config) targets[target] = { executor: config.executor, inputs: config.inputs };
      }
      const namedInputs =
        expected === undefined
          ? project.namedInputs
          : (expected.namedInputs as ProjectConfiguration["namedInputs"]);
      nodes[name] = {
        name,
        type: "lib",
        data: { name, root: project.root, tags: project.tags, namedInputs, targets },
      };
    }
    const { HashPlanInspector } = loadHashPlanInspector(workspaceRoot);
    const inspector = new HashPlanInspector(
      { nodes, dependencies, externalNodes },
      workspaceRoot,
      nxJsonConfiguration,
    );
    await inspector.init();
    const results = new Map<string, string[]>();
    for (const [target, projects] of byTarget) {
      const inspected = inspector.inspectHashPlan(projects, [target], undefined, {}, {}, true);
      for (const project of projects) {
        const id = `${project}:${target}`;
        const inputs = inspected?.[id];
        if (!Array.isArray(inputs) || !inputs.every((input) => typeof input === "string")) {
          throw new Error(`no hash plan for ${id}`);
        }
        results.set(id, inputs);
      }
    }
    return results;
  }
  try {
    const expected = await plans(true);
    const actual = await plans(false);
    for (const [id, inputs] of expected) {
      const kept = new Set(actual.get(id));
      const lost = [...new Set(inputs)].filter((input) => !kept.has(input));
      if (lost.length)
        losses.set(id, lost.map((input) => input.replace(/^file:/, "")).sort(compareText));
    }
  } catch (error) {
    throw new Error(
      `nx-rust: cannot check inferred Rust inputs with HashPlanInspector of the installed Nx (${messageOf(error).split("\n")[0]}). Remove the input override or use a supported Nx version.`,
    );
  }
  return losses;
}

// Artifacts need protection even before the first build creates them.
// @mara implements REQ-TARGET-DEFAULT-GUARD
export function excludedOutputs(
  root: string,
  project: ProjectConfiguration,
  target: string,
  expected: TargetConfiguration,
  merged: TargetConfiguration,
): string[] {
  const resolve = loadTargetOutputs(root);
  const match = loadNxNative(root).matchGlobPaths;
  const name = project.name;
  if (name === undefined) return [];
  const lost = new Set<string>();
  for (const configuration of [undefined, ...Object.keys(merged.configurations ?? {})]) {
    const outputs = (list: string[]) =>
      resolve(
        { project: name, target, configuration },
        {},
        {
          name,
          type: "lib",
          data: { ...project, targets: { [target]: { ...merged, outputs: list } } },
        },
      );
    // Nx compares relative exclusions with suffixes of absolute paths, including parents.
    const exclusions = (list: string[]) =>
      list
        .filter((path) => path.startsWith("!"))
        .map((path) => {
          const pattern = path.slice(1);
          return isAbsolute(pattern) ? pattern : `**/${pattern}`;
        });
    const declared = outputs(expected.outputs ?? []);
    const before = exclusions(declared);
    const after = exclusions(outputs(merged.outputs ?? []));
    for (const file of declared) {
      if (file.startsWith("!")) continue;
      const paths = [absolutePath(root, file)];
      for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1))
        paths.push(absolutePath(root, file.slice(0, i)));
      if (
        after.length &&
        match(after, paths).some(Boolean) &&
        !(before.length && match(before, paths).some(Boolean))
      )
        lost.add(file);
    }
  }
  return [...lost];
}
