import type { CreateNodes, NxJsonConfiguration } from "@nx/devkit";
import { pushMap } from "../common";
import { checkNxForGraph } from "../compatibility/nx-version";
import { cacheContext } from "./caching";
import { computationReports } from "./computation-reports";
import { discoverWorkspaces } from "./discovery";
import { checkEntries, manifestPattern } from "./entries";
import type { TargetWarning } from "./collisions";
import { CargoGraph, inferProjects, projectNodes, withWarningsInputs } from "./projects";
import { readPluginOptions, readSettings } from "./settings";
import { type PlacedWarning, targetDefaultCauses } from "./target-defaults";
import { workspaceStrategies } from "./unification";

interface Outcome {
  sequence: number;
  workspaceRoot: string;
  graph?: CargoGraph;
  targetWarnings?: readonly PlacedWarning[];
}

// Per-entry registration keyed by each plugin copy's unique `createNodes` tuple
// so later hooks (`createDependencies`, `createMetadata`) stay isolated per entry.
// @mara implements REQ-MULTI-WORKSPACE
// @mara implements REQ-INFERRED-PROJECTS
// @mara implements REQ-TARGET-DEFAULT-GUARD
export class Registration {
  readonly createNodes: CreateNodes;
  private started = 0;
  private latest: Outcome | undefined;
  private options: { value: unknown } | undefined;

  constructor() {
    this.createNodes = [
      manifestPattern,
      async (manifests, options, context) => {
        const graph = await this.discover(
          manifests,
          context.workspaceRoot,
          options,
          context.nxJsonConfiguration,
        );
        // Nx plugins have no warning channel; stderr reaches the terminal directly
        // and the daemon log file under the Nx daemon.
        for (const warning of graph.discovery.warnings) {
          console.warn(warning);
        }
        // Clone because Nx mutates returned nodes in place during merging, while
        // `createDependencies` compares against the original inferred graph.
        return structuredClone(projectNodes(graph.projects));
      },
    ];
    registrations.set(this.createNodes, this);
  }

  async discover(
    manifests: readonly string[],
    workspaceRoot: string,
    options?: unknown,
    nxJson?: NxJsonConfiguration,
  ): Promise<CargoGraph> {
    // Before the first await: decides which graph computation this call joins.
    const reports = computationReports();
    this.claim(options);
    const sequence = ++this.started;
    let graph: CargoGraph | undefined;
    try {
      const nxWarning = checkNxForGraph(workspaceRoot, reports);
      const pluginOptions = readPluginOptions(options);
      const discovery = await discoverWorkspaces(manifests, workspaceRoot, reports);
      const settings = readSettings(discovery, pluginOptions);
      const view = await checkEntries(discovery, manifests, nxJson, reports);
      const strategies = workspaceStrategies(discovery, settings);
      const context = await cacheContext(
        discovery,
        nxJson,
        nxWarning === undefined ? [] : [nxWarning],
        reports,
        view,
        strategies,
      );
      const projects = inferProjects(discovery, settings, context);
      const causes = await targetDefaultCauses(projects, nxJson, workspaceRoot, view?.self);
      graph = {
        discovery,
        strategies,
        projects: withWarningsInputs(projects, workspaceRoot, causes),
        declaredPatterns: [
          ...projects.flatMap((project) => project.declaredPatterns),
          ...(context.declaredPatterns ?? []),
        ],
      };
      return graph;
    } finally {
      if (this.latest === undefined || this.latest.sequence < sequence) {
        this.latest = { sequence, workspaceRoot, graph };
      }
    }
  }

  private claim(options: unknown): void {
    if (this.options !== undefined && this.options.value !== options) {
      throw entryError("createNodes", "it got other options than the entry's earlier call");
    }
    this.options ??= { value: options };
  }

  forHook(hook: string, options: unknown): this {
    if (this.options !== undefined && this.options.value !== options) {
      throw entryError(hook, "it got other options than the entry's createNodes");
    }
    return this;
  }

  graphForDependencies(workspaceRoot: string): CargoGraph | undefined {
    if (this.latest === undefined || this.latest.workspaceRoot !== workspaceRoot) {
      throw new Error(
        `nx-rust found no Cargo workspaces for ${workspaceRoot}: Nx asked for the dependencies before the projects. Please report this at https://github.com/convesoft/nx-rust/issues together with the Nx version and command.`,
      );
    }
    return this.latest.graph;
  }

  recordTargetWarnings(workspaceRoot: string, warnings: readonly PlacedWarning[]): void {
    if (this.latest?.workspaceRoot === workspaceRoot) {
      this.latest.targetWarnings = warnings;
    }
  }

  targetWarnings(workspaceRoot: string): Map<string, TargetWarning[]> {
    const byProject = new Map<string, TargetWarning[]>();
    if (this.latest?.workspaceRoot !== workspaceRoot) {
      return byProject;
    }
    for (const { project, target, warning } of this.latest.targetWarnings ?? []) {
      pushMap(byProject, project, { target, warning });
    }
    return byProject;
  }
}

const registrations = new WeakMap<object, Registration>();

export function registrationOf(plugin: unknown, hook = "createDependencies"): Registration {
  const createNodes = (plugin as { createNodes?: unknown } | null | undefined)?.createNodes;
  const registration =
    typeof createNodes === "object" && createNodes !== null
      ? registrations.get(createNodes)
      : undefined;
  if (registration === undefined) {
    throw entryError(
      hook,
      "Nx did not call it as a method of its copy of the plugin for the entry",
    );
  }
  return registration;
}

export function entryRegistration(plugin: unknown, hook: string, options: unknown): Registration {
  return registrationOf(plugin, hook).forHook(hook, options);
}

// Fail rather than answer with another entry's projects (GOAL-TRUSTED-CACHE).
function entryError(hook: string, reason: string): Error {
  return new Error(
    `nx-rust could not tell which of its entries in nx.json Nx called ${hook} for: ${reason}. It stops rather than answer with the projects of another entry. Please report this at https://github.com/convesoft/nx-rust/issues together with the Nx version, the plugin's entries in nx.json and the command.`,
  );
}
