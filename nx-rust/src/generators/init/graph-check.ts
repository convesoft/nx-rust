import type {
  CreateDependenciesContext,
  NxJsonConfiguration,
  PluginConfiguration,
  ProjectConfiguration,
} from "@nx/devkit";
import { basename } from "node:path";
import { isRecord, messageOf } from "../../common";
import {
  loadDevkitInternals,
  loadGetPlugins,
  loadRetrieveWorkspaceFiles,
  NxBridgeError,
  readNxPackageVersion,
} from "../../compatibility/nx-bridge";
import { describeNxMajors, nxVerdictFor, supportedNxMajors } from "../../compatibility/nx-version";
import type { CargoWorkspace } from "../../graph/discovery";
import type { FeatureUnification } from "../../graph/settings";
import { registrationOf } from "../../graph/registration";
import plugin = require("../../index");

export const pluginName = "@convesoft/nx-rust";

export interface GraphCheck {
  manifests: string[];
  workspaces: CargoWorkspace[];
  nextestWorkspaces?: string[];
  affectedTestsWorkspaces?: string[];
  strategies?: ReadonlyMap<string, FeatureUnification>;
}

export class GraphCheckError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join("\n\n"));
    this.name = "GraphCheckError";
  }
}

export class UnsupportedNxError extends Error {
  constructor(
    readonly nxVersion: string | undefined,
    readonly detail: string,
  ) {
    const nx = nxVersion === undefined ? "the installed Nx" : `the installed Nx ${nxVersion}`;
    super(
      [
        `nx-rust cannot check this repository with ${nx}: ${detail}.`,
        `This version of ${pluginName} supports ${describeNxMajors(supportedNxMajors())}. It runs the checks of graph creation through parts of Nx that are not public API, and ${nx} does not have them in the form it expects.`,
        `Use a supported Nx version, or a version of ${pluginName} that supports ${nx}.`,
      ].join("\n"),
    );
    this.name = "UnsupportedNxError";
  }
}

export function isPluginEntry(entry: PluginConfiguration): boolean {
  return (typeof entry === "string" ? entry : entry.plugin) === pluginName;
}

/** Runs Nx project configuration and dependency creation in-memory with `nxJson` before `init` writes anything. */
// @mara implements REQ-INIT
// @mara implements REQ-DIAGNOSTICS
export async function checkGraphCreation(
  nxJson: NxJsonConfiguration,
  workspaceRoot: string,
): Promise<GraphCheck> {
  let verdict: ReturnType<typeof nxVerdictFor>;
  try {
    verdict = nxVerdictFor(workspaceRoot, process.env);
  } catch (error) {
    throw new GraphCheckError([messageOf(error)]);
  }
  if (verdict.kind === "error") {
    throw new GraphCheckError([verdict.message]);
  }
  const nx = nxInternals(workspaceRoot);
  const plugins = nxJson.plugins ?? [];
  // Copy the plugin module per entry so each gets its own registration, matching Nx's plugin loader.
  const entries = plugins.flatMap((entry, index) =>
    isPluginEntry(entry) ? [{ entry, index, copy: { ...plugin, name: pluginName } }] : [],
  );
  const loaded = new Map(
    entries.map(({ entry, index, copy }) => [index, new nx.LoadedNxPlugin(copy, entry, index)]),
  );
  const others = await loadOtherPlugins(nx, nxJson, workspaceRoot);
  const otherSpecified = [...others.specifiedPlugins];
  const specifiedPlugins = plugins.map(
    (_entry, index) => loaded.get(index) ?? otherSpecified.shift(),
  );

  const errors: string[] = [];
  const result = await whileCreatingGraph(async () => {
    try {
      return await nx.retrieveProjectConfigurations(
        { specifiedPlugins, defaultPlugins: others.defaultPlugins },
        workspaceRoot,
        nxJson,
      );
    } catch (error) {
      if (nx.isProjectConfigurationsError(error)) {
        errors.push(...errorMessages(error));
        return error.partialProjectConfigurationsResult;
      }
      throw error;
    }
  });
  const configurations = readConfigurations(result, nx.version);
  const context = await dependenciesContext(nx, configurations, nxJson, workspaceRoot);
  for (const [, loadedEntry] of [...loaded].sort(([a], [b]) => a - b)) {
    try {
      await loadedEntry.createDependencies?.(context);
    } catch (cause) {
      errors.push(dependenciesErrorMessage(nx, pluginName, cause));
    }
  }
  if (errors.length > 0) {
    throw new GraphCheckError(errors);
  }

  const workspaces = new Map<string, CargoWorkspace>();
  const nextestWorkspaces = new Set<string>();
  const affectedTestsWorkspaces = new Set<string>();
  const strategies = new Map<string, FeatureUnification>();
  for (const { copy } of entries) {
    const graph = registrationOf(copy).graphForDependencies(workspaceRoot);
    for (const workspace of graph?.discovery.workspaces ?? []) {
      if (!workspaces.has(workspace.root)) {
        workspaces.set(workspace.root, workspace);
        const strategy = graph?.strategies?.get(workspace.root);
        if (strategy !== undefined) {
          strategies.set(workspace.root, strategy.featureUnification);
        }
      }
    }
    for (const project of graph?.projects ?? []) {
      if (project.settings.workspace.testRunner === "nextest") {
        nextestWorkspaces.add(project.workspace.root);
      }
      if (project.settings.workspace.affectedTests) {
        affectedTestsWorkspaces.add(project.workspace.root);
      }
    }
  }
  return {
    manifests: [
      ...new Set(
        configurations.matchingProjectFiles.filter((file) => basename(file) === "Cargo.toml"),
      ),
    ].sort(),
    workspaces: [...workspaces.values()],
    nextestWorkspaces: [...nextestWorkspaces].sort(),
    affectedTestsWorkspaces: [...affectedTestsWorkspaces].sort(),
    strategies,
  };
}

function nxInternals(workspaceRoot: string) {
  const version = readNxPackageVersion(workspaceRoot);
  try {
    return {
      version,
      ...loadDevkitInternals(
        workspaceRoot,
        ["LoadedNxPlugin", "retrieveProjectConfigurations", "isProjectConfigurationsError"],
        { optional: ["ProcessDependenciesError"] },
      ),
      ...loadGetPlugins(workspaceRoot),
      ...loadRetrieveWorkspaceFiles(workspaceRoot, ["retrieveWorkspaceFiles"]),
    };
  } catch (error) {
    if (error instanceof NxBridgeError) {
      const detail =
        error.failure.kind === "load"
          ? `${error.failure.module} could not be loaded (${error.failure.fullReason})`
          : error.message;
      throw new UnsupportedNxError(version, detail);
    }
    throw error;
  }
}

type NxInternals = ReturnType<typeof nxInternals>;

interface SeparatedPlugins {
  specifiedPlugins: unknown[];
  defaultPlugins: unknown[];
}

async function loadOtherPlugins(
  nx: NxInternals,
  nxJson: NxJsonConfiguration,
  workspaceRoot: string,
): Promise<SeparatedPlugins> {
  const otherEntries = (nxJson.plugins ?? []).filter((entry) => !isPluginEntry(entry));
  let separated: unknown;
  try {
    separated = await nx.getPluginsSeparated({ ...nxJson, plugins: otherEntries }, workspaceRoot);
  } catch (error) {
    throw new GraphCheckError([messageOf(error)]);
  }
  const { specifiedPlugins, defaultPlugins } = (separated ?? {}) as Partial<SeparatedPlugins>;
  if (
    !Array.isArray(specifiedPlugins) ||
    !Array.isArray(defaultPlugins) ||
    specifiedPlugins.length !== otherEntries.length
  ) {
    throw new UnsupportedNxError(
      nx.version,
      "the result of getPluginsSeparated from nx/src/project-graph/plugins/get-plugins is not one specified plugin per entry and a list of default plugins",
    );
  }
  return { specifiedPlugins, defaultPlugins };
}

interface Configurations {
  projects: Record<string, ProjectConfiguration>;
  projectRootMap: Record<string, string>;
  externalNodes: CreateDependenciesContext["externalNodes"];
  matchingProjectFiles: string[];
}

function readConfigurations(result: unknown, nxVersion: string | undefined): Configurations {
  const value = (result ?? {}) as Partial<Configurations>;
  if (
    !Array.isArray(value.matchingProjectFiles) ||
    !value.matchingProjectFiles.every((file) => typeof file === "string")
  ) {
    throw new UnsupportedNxError(
      nxVersion,
      "the result of retrieveProjectConfigurations from nx/src/devkit-internals has no matchingProjectFiles list of file paths",
    );
  }
  if (!isRecord(value.projects) || !isRecord(value.projectRootMap)) {
    throw new UnsupportedNxError(
      nxVersion,
      "the result of retrieveProjectConfigurations from nx/src/devkit-internals has no projects and projectRootMap by project root",
    );
  }
  return {
    projects: value.projects as Record<string, ProjectConfiguration>,
    projectRootMap: value.projectRootMap as Record<string, string>,
    externalNodes: value.externalNodes ?? {},
    matchingProjectFiles: value.matchingProjectFiles,
  };
}

async function dependenciesContext(
  nx: NxInternals,
  configurations: Configurations,
  nxJson: NxJsonConfiguration,
  workspaceRoot: string,
): Promise<CreateDependenciesContext> {
  const projects: Record<string, ProjectConfiguration> = {};
  for (const project of Object.values(configurations.projects)) {
    projects[project.name] = project;
  }
  const files = (await nx.retrieveWorkspaceFiles(workspaceRoot, configurations.projectRootMap)) as {
    fileMap?: CreateDependenciesContext["fileMap"];
  } | null;
  const fileMap = files?.fileMap;
  if (!fileMap || !isRecord(fileMap.projectFileMap) || !Array.isArray(fileMap.nonProjectFiles)) {
    throw new UnsupportedNxError(
      nx.version,
      "the result of retrieveWorkspaceFiles from nx/src/project-graph/utils/retrieve-workspace-files has no fileMap with projectFileMap and nonProjectFiles",
    );
  }
  return {
    nxJsonConfiguration: nxJson,
    projects,
    externalNodes: configurations.externalNodes,
    workspaceRoot,
    fileMap,
    filesToProcess: fileMap,
  };
}

async function whileCreatingGraph<T>(create: () => Promise<T>): Promise<T> {
  const graphCreation = globalThis as { NX_GRAPH_CREATION?: boolean };
  const wasCreating = graphCreation.NX_GRAPH_CREATION;
  graphCreation.NX_GRAPH_CREATION = true;
  try {
    return await create();
  } finally {
    if (wasCreating === undefined) {
      delete graphCreation.NX_GRAPH_CREATION;
    } else {
      graphCreation.NX_GRAPH_CREATION = wasCreating;
    }
  }
}

function errorMessages(error: { errors?: unknown; message?: unknown }): string[] {
  const messages = Array.isArray(error.errors)
    ? error.errors.map((e: { message?: unknown } | null) => e?.message)
    : [];
  return messages.length > 0 && messages.every((message) => typeof message === "string")
    ? messages
    : [String(error.message ?? error)];
}

function dependenciesErrorMessage(nx: NxInternals, name: string, cause: unknown): string {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  return nx.ProcessDependenciesError === undefined
    ? `The "${name}" plugin threw an error while creating dependencies: ${error.message}`
    : new nx.ProcessDependenciesError(name, { cause: error }).message;
}
