import type {
  CreateDependenciesContext,
  ProjectConfiguration,
  TargetConfiguration,
} from "@nx/devkit";
import { formatList } from "../common";
import { pluginOptions, pluginVersionOption, targetTakes } from "../executors/command";
import { declaredExecutorOptions } from "../executors/declared-options";
import { nxGraphInternals } from "./nx-internals";
import type { TargetNames } from "./options";
import type { CargoGraph, CargoProject } from "./projects";
import { ProjectSettings, TargetTable, targetHeader } from "./settings";
import {
  cargoExecutor,
  type InferredTargetName,
  inferredTargetNames,
  lockfileExecutor,
  releasePublishExecutor,
  releasePublishTarget,
  type TargetCargoMetadata,
  targetCargoMetadataKey,
} from "./targets";

// Lays `[workspace.metadata.nx]` then `[package.metadata.nx]` target tables over
// inferred targets using Nx's merge rules. Workspace tables matching an inferred
// target name only apply to members that have that inferred target.
// @mara implements REQ-METADATA-OVERRIDES
export function applyTargetTables(
  projects: readonly {
    project: { settings: ProjectSettings };
    targets: Record<string, TargetConfiguration>;
  }[],
  workspaceRoot: string,
  targetNames: TargetNames,
): Record<string, TargetConfiguration>[] {
  if (projects.every(({ project }) => project.settings.targets.length === 0)) {
    return projects.map(({ targets }) => targets);
  }
  const { mergeTargetConfigurations } = nxGraphInternals(workspaceRoot);
  const inferredNames = new Set<string>(inferredTargetNames.map((n) => targetNames[n] ?? n));
  const problems = new Set<string>();
  const merged = projects.map(({ project, targets }) => {
    const result = { ...targets };
    const applied: TargetTable[] = [];
    // Track tables whose fields survive merge; a differing executor replaces prior tables.
    const kept = new Map<string, TargetTable[]>();
    for (const table of project.settings.targets) {
      if (
        targets[table.name] === undefined &&
        table.table === "[workspace.metadata.nx]" &&
        inferredNames.has(table.name)
      ) {
        continue;
      }
      const before = result[table.name];
      const replaces =
        before?.executor !== undefined &&
        table.target.executor !== undefined &&
        table.target.executor !== before.executor;
      kept.set(table.name, [...(replaces ? [] : (kept.get(table.name) ?? [])), table]);
      applied.push(table);
      // Clone per project so projects never share objects Nx may mutate.
      result[table.name] = mergeTargetConfigurations(
        structuredClone(table.target),
        before,
        undefined,
        undefined,
        undefined,
        false,
      );
    }
    // Record when a metadata table disables caching on an inferred target so the
    // executor rejects re-enabling cache from another configuration layer.
    for (const [name, tables] of kept) {
      const after = result[name];
      const setter = [...tables].reverse().find((t) => t.target.cache !== undefined);
      const metadata = after.metadata?.[targetCargoMetadataKey] as TargetCargoMetadata | undefined;
      if (
        targets[name]?.cache === true &&
        after.cache !== true &&
        setter !== undefined &&
        metadata !== undefined &&
        metadata.uncached === undefined
      ) {
        result[name] = {
          ...after,
          metadata: {
            ...after.metadata,
            [targetCargoMetadataKey]: {
              ...metadata,
              uncached: `${targetHeader(setter.table, name)} in ${setter.manifest} sets cache = false`,
            },
          },
        };
      }
    }
    // Validate after merging so extra-target options are checked against the final executor.
    for (const table of applied) {
      const target = result[table.name];
      const runs =
        kept.get(table.name)?.includes(table) && target.command === undefined
          ? target.executor
          : undefined;
      for (const p of tableProblems(table, targets[table.name], runs, project.settings))
        problems.add(p);
    }
    return result;
  });
  if (problems.size > 0) throw new Error([...problems].join("\n"));
  return merged;
}

function tableProblems(
  table: TargetTable,
  inferred: TargetConfiguration | undefined,
  runs: string | undefined,
  settings: ProjectSettings,
): string[] {
  if (inferred === undefined) return optionProblems(table, undefined, runs);
  const { target, manifest, name } = table;
  const header = targetHeader(table.table, name);
  const problems: string[] = [];
  if (
    target.inputs !== undefined &&
    !(Array.isArray(target.inputs) && target.inputs.includes("..."))
  ) {
    problems.push(
      `${manifest}: ${header} sets "inputs" without "..." on the inferred target "${name}". The list would replace the inferred inputs, and the cache key would lose the toolchain, the environment and the files of the crate's dependencies. Put "..." where the inferred inputs belong, such as inputs = ["...", { env = "DATABASE_URL" }].`,
    );
  }
  if (target.executor !== undefined && target.executor !== inferred.executor) {
    problems.push(
      `${manifest}: ${header} sets "executor" to ${JSON.stringify(target.executor)} on the inferred target "${name}", which runs ${JSON.stringify(inferred.executor)}. Nx would use the table in place of the inferred target. To run something else, define a target under a name of its own.`,
    );
  }
  if (target.command !== undefined) {
    problems.push(
      `${manifest}: ${header} sets "command" on the inferred target "${name}". Nx would run the command in place of the inferred target. To run another command, define a target under a name of its own.`,
    );
  }
  if (isInferredTest(inferred) && !settings.workspace.affectedTests) {
    for (const place of affectedTestsPlaces(
      target,
      () => targetHeader(table.table, name, "options"),
      (cfg) => targetHeader(table.table, name, "configurations", cfg),
    )) {
      problems.push(
        `${manifest}: ${place} sets "affectedTests" to true, but the Cargo workspace in ${settings.workspace.rootManifest} does not use the selection of affected tests, so the option can only turn it off. Remove it, or turn selection on with affectedTests = true under [workspace.metadata.nx] in ${settings.workspace.rootManifest}.`,
      );
    }
  }
  if (
    target.command === undefined &&
    (target.executor ?? inferred.executor) === inferred.executor
  ) {
    problems.push(...optionProblems(table, inferred, inferred.executor));
  }
  return problems;
}

// @mara implements REQ-UNKNOWN-METADATA-OPTIONS
function optionProblems(
  table: TargetTable,
  inferred: TargetConfiguration | undefined,
  executor: string | undefined,
): string[] {
  const { target, manifest, name } = table;
  const declared = executor === undefined ? undefined : declaredExecutorOptions().get(executor);
  if (executor === undefined || declared === undefined) return [];
  const inferredName: InferredTargetName | undefined =
    inferred?.metadata?.[targetCargoMetadataKey]?.target;
  const takes = (option: string) =>
    !pluginOptions.has(option) &&
    declared.has(option) &&
    (inferredName === undefined || targetTakes(inferredName, option));
  const offered = [...declared].filter(takes);
  const subject =
    inferredName === undefined
      ? `the target "${name}"`
      : inferredName === name
        ? `the inferred target "${name}"`
        : `the inferred target "${inferredName}", named "${name}" by targetNames`;
  const pause = inferredName !== undefined && inferredName !== name ? "," : "";
  const offeredBy = inferredName === undefined ? `${executor} knows` : `"${name}" takes`;
  const places: [string, Record<string, unknown>][] = [
    [targetHeader(table.table, name, "options"), target.options ?? {}],
    ...Object.entries(target.configurations ?? {}).map(
      ([cfg, opts]): [string, Record<string, unknown>] => [
        targetHeader(table.table, name, "configurations", cfg),
        opts ?? {},
      ],
    ),
  ];
  const problems: string[] = [];
  const loose = (s: string) => s.toLowerCase().replace(/[-_]/g, "");
  for (const [place, options] of places) {
    for (const key of Object.keys(options)) {
      if (takes(key)) continue;
      const option = JSON.stringify(key);
      if (key === pluginVersionOption && declared.has(key)) {
        problems.push(
          `${manifest}: ${place} sets the option ${option}, which only the plugin sets: it carries the plugin's version into the cache key, and a value set by hand would replace it, so that Nx could restore results of another version of the plugin. Remove it.`,
        );
        continue;
      }
      if (pluginOptions.has(key) && declared.has(key)) {
        problems.push(
          `${manifest}: ${place} sets the option ${option}, which only the plugin sets: ${pluginOptions.get(key)}. Remove it.`,
        );
        continue;
      }
      const similar = offered.find((c) => loose(c) === loose(key));
      problems.push(
        [
          declared.has(key)
            ? `${manifest}: ${place} sets the option ${option}, which ${subject}${pause} does not take.`
            : `${manifest}: ${place} sets the option ${option}, which ${executor}, the executor of ${subject}, does not know.`,
          similar === undefined ? undefined : `Did you mean "${similar}"?`,
          `The options that ${offeredBy} are ${formatList(offered.map((c) => `"${c}"`))}.`,
          inferredName === undefined
            ? `${executor} runs only the targets that nx-rust infers; to run another cargo command, define a target with a "command" instead.`
            : undefined,
        ]
          .filter((s) => s !== undefined)
          .join(" "),
      );
    }
  }
  return problems;
}

function affectedTestsPlaces(
  target: TargetConfiguration,
  onOptions: () => string,
  onConfig: (cfg: string) => string,
): string[] {
  return [
    ...(target.options?.affectedTests === true ? [onOptions()] : []),
    ...Object.entries(target.configurations ?? {})
      .filter(([, values]) => values?.affectedTests === true)
      .map(([cfg]) => onConfig(cfg)),
  ];
}

function checkMergedProjects(
  graph: CargoGraph,
  projects: CreateDependenciesContext["projects"],
  visit: (
    own: CargoProject,
    name: string,
    merged: ProjectConfiguration,
    problems: string[],
  ) => void,
  byGraphOrder = false,
): void {
  const problems: string[] = [];
  if (byGraphOrder) {
    const byRoot = new Map(Object.entries(projects).map(([name, p]) => [p.root, { name, p }]));
    for (const own of graph.projects) {
      const merged = byRoot.get(own.root);
      if (merged !== undefined) visit(own, merged.name, merged.p, problems);
    }
  } else {
    const byRoot = new Map(graph.projects.map((own) => [own.root, own]));
    for (const [name, p] of Object.entries(projects)) {
      const own = byRoot.get(p.root);
      if (own !== undefined) visit(own, name, p, problems);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

// @mara implements REQ-AFFECTED-TESTS
export function failOnAffectedTestsOption(
  graph: CargoGraph,
  projects: CreateDependenciesContext["projects"],
): void {
  checkMergedProjects(
    graph,
    projects,
    (own, name, merged, problems) => {
      if (own.pkg === undefined || own.settings.workspace.affectedTests) return;
      for (const [target, cfg] of Object.entries(merged.targets ?? {})) {
        if (!isInferredTest(cfg)) continue;
        const where = affectedTestsPlaces(
          cfg,
          () => "among its options",
          (c) => `in its configuration "${c}"`,
        );
        if (where.length > 0) {
          const workspace = own.settings.workspace.rootManifest;
          problems.push(
            `The target "${target}" of the project "${name}" (${own.manifest}) sets "affectedTests" to true ${where.join(" and ")}, but the Cargo workspace in ${workspace} does not use the selection of affected tests, so the option can only turn it off. The value comes from a targetDefaults entry in nx.json, or from a project.json or package.json in ${own.root}: run \`nx show target ${name}:${target} --json\` and look under sourceMap for the file. Remove it there, or turn selection on with affectedTests = true under [workspace.metadata.nx] in ${workspace}.`,
          );
        }
      }
    },
    true,
  );
}

const isInferredTest = (target: TargetConfiguration): boolean =>
  target.executor === cargoExecutor && target.metadata?.[targetCargoMetadataKey]?.target === "test";

// Nx can keep the inferred metadata on a replacement script. Check the
// merged executor against the original target before a cache hit can skip
// the crate executor and its dependency checks.
// @mara implements REQ-MIXED-PROJECTS
// @mara implements REQ-EXTERNAL-DEPS
// @mara implements REQ-STABLE-FEATURES
export function failOnReplacedWorkspaceChecks(
  graph: CargoGraph,
  projects: CreateDependenciesContext["projects"],
): void {
  checkMergedProjects(graph, projects, (workspace, name, project, problems) => {
    if (!workspace.isWorkspaceProject) return;
    for (const [target, inferred] of Object.entries(workspace.targets)) {
      const kind = inferred.metadata?.[targetCargoMetadataKey]?.target;
      if (
        inferred.executor !== lockfileExecutor ||
        (kind !== "lockfile" && kind !== "hakari-check")
      ) {
        continue;
      }
      const executor = project.targets?.[target]?.executor;
      if (executor !== lockfileExecutor) {
        const check = kind === "lockfile" ? "lockfile digests" : "Hakari drift check";
        problems.push(
          `${name}:${target} (${workspace.manifest}) uses ${executor ?? "no executor"} instead of ${lockfileExecutor}. Cached Rust tasks need the ${check}. Rename the conflicting script or target, or set targetNames.${kind} to an unused name in the @convesoft/nx-rust options in nx.json.`,
        );
      }
    }
  });
}

// Check the merged targets during graph creation. A cache hit bypasses both
// the individual and batch publish executors.
// @mara implements REQ-RELEASE
export function failOnCachedPublish(
  graph: CargoGraph,
  projects: CreateDependenciesContext["projects"],
): void {
  checkMergedProjects(graph, projects, (own, name, project, problems) => {
    const target = project.targets?.[releasePublishTarget];
    if (target?.executor !== releasePublishExecutor || target.cache !== true) return;
    const folder = project.root === "." ? "" : `${project.root}/`;
    const tables = own.settings.targets
      .filter(({ name, target }) => name === releasePublishTarget && target.cache === true)
      .map(({ table, manifest }) => `${targetHeader(table, releasePublishTarget)} in ${manifest}`);
    const remedy =
      own.targets[releasePublishTarget]?.cache === true && tables.length > 0
        ? `Remove cache = true from ${tables.join(" and ")}.`
        : `Remove "cache": true from the target in ${folder}project.json or ${folder}package.json. If another plugin enables caching, change its configuration in nx.json.`;
    problems.push(
      `${name}:${releasePublishTarget} cannot use caching. A cache hit would skip the upload even if you changed registries. ${remedy}`,
    );
  });
}
