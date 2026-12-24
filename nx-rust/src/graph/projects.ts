import type { CreateNodesResultArray, TargetConfiguration } from "@nx/devkit";
import { dirname, join, relative } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { CacheContext, projectWarnings } from "./caching";
import { cargoMetadata, cargoMetadataKey } from "./collisions";
import {
  DeclaredPattern,
  declaredFiles,
  knownCargoDirectories,
  pluginProjectRoots,
} from "./declared-files";
import type { CargoDiscovery, CargoWorkspace } from "./discovery";
import { Input, InputDefinition, InputSettings, namedInputs } from "./inputs";
import { separateReports } from "./outputs";
import { pluginPackageName } from "./plugin-package";
import type { GraphSettings, ProjectSettings } from "./settings";
import { applyTargetTables } from "./target-tables";
import { cargoExecutor, inferTargets, nameTargets, targetCargoMetadataKey } from "./targets";
import type { WorkspaceStrategy } from "./unification";
import { warningsInput } from "./warnings";

export const rootWorkspaceProjectName = "cargo-workspace";

export type NamedProject =
  | {
      kind: "crate";
      pkg: CargoPackage;
      workspace: CargoWorkspace;
      name?: string;
      namePrefix?: string;
    }
  | { kind: "workspace"; workspace: CargoWorkspace; name?: string };

// Single source of truth for inferred project names; commands never address crates by this name
// because Nx replaces it with `package.json`/`project.json` names in mixed folders.
// @mara implements REQ-PROJECT-NAMES
export function projectName(project: NamedProject): string {
  if (project.name !== undefined) return project.name;
  if (project.kind === "crate") return `${project.namePrefix ?? ""}${project.pkg.name}`;
  const { root } = project.workspace;
  return root === "." ? rootWorkspaceProjectName : root.split("/").join("-");
}

/** A crate or virtual workspace project; search the graph by `root`, not `name` (Nx may replace `name`). */
export interface CargoProject {
  name: string;
  root: string;
  manifest: string;
  workspace: CargoWorkspace;
  pkg?: CargoPackage;
  isWorkspaceProject: boolean;
  targets: Record<string, TargetConfiguration>;
  settings: ProjectSettings;
  namedInputs: Record<string, Input[]>;
  warnings: string[];
  declaredPatterns: DeclaredPattern[];
  strategy?: WorkspaceStrategy;
}

export interface CargoGraph {
  discovery: CargoDiscovery;
  projects: CargoProject[];
  declaredPatterns?: DeclaredPattern[];
  strategies?: ReadonlyMap<string, WorkspaceStrategy>;
}

// @mara implements REQ-INFERRED-PROJECTS
// @mara implements REQ-WORKSPACE-PROJECT
// @mara implements REQ-MIXED-PROJECTS
export function inferProjects(
  discovery: CargoDiscovery,
  settings: GraphSettings,
  context: CacheContext,
): CargoProject[] {
  const projects: Omit<
    CargoProject,
    "targets" | "namedInputs" | "warnings" | "declaredPatterns"
  >[] = [];
  const withStrategy = (workspace: CargoWorkspace) => {
    const strategy = context.strategies?.get(workspace.root);
    return strategy === undefined ? {} : { strategy };
  };
  for (const workspace of discovery.workspaces) {
    const rootManifest = join(workspace.report.workspace_root, "Cargo.toml");
    for (const pkg of workspace.members) {
      const own = settings.crate(pkg);
      projects.push({
        name: projectName({
          kind: "crate",
          pkg,
          workspace,
          name: own.name,
          namePrefix: own.workspace.namePrefix,
        }),
        root: relative(discovery.workspaceRoot, dirname(pkg.manifest_path)) || ".",
        manifest: relative(discovery.workspaceRoot, pkg.manifest_path),
        workspace,
        pkg,
        isWorkspaceProject: pkg.manifest_path === rootManifest,
        settings: own,
        ...withStrategy(workspace),
      });
    }
    const rootIsCrate = workspace.report.packages.some((pkg) => pkg.manifest_path === rootManifest);
    if (!rootIsCrate && workspace.rootManifestHanded) {
      const own = settings.workspaceProject(workspace);
      projects.push({
        name: projectName({ kind: "workspace", workspace, name: own.name }),
        root: workspace.root,
        manifest: workspace.rootManifest,
        workspace,
        isWorkspaceProject: true,
        settings: own,
        ...withStrategy(workspace),
      });
    }
  }
  const projectRoots = pluginProjectRoots(discovery);
  const cargoDirectories = knownCargoDirectories(discovery);
  const declared = new Map(
    projects.map((project) => [
      project,
      declaredFiles(project.settings.fileInputs, project.workspace, discovery.workspaceRoot, {
        crate: project.pkg?.name ?? project.name,
        projectRoots,
        cargoDirectories,
      }),
    ]),
  );
  const problems = new Set([
    ...context.declaredFileProblems,
    ...[...declared.values()].flatMap((files) => files.problems),
  ]);
  if (problems.size > 0) throw new Error([...problems].join("\n"));

  const projectInputs = projects.map((project) =>
    inputSettings(project.settings, declared.get(project)?.filesets ?? [], project.strategy),
  );
  const { targetNames } = settings.options;
  const named = nameTargets(
    projects.map((project, index) => ({
      project,
      targets: inferTargets(
        project,
        context,
        settings.options.locked,
        {
          settings: projectInputs[index],
          targetTables: (target) => {
            const finalName = targetNames[target] ?? target;
            return project.settings.targets
              .filter((table) => table.name === finalName)
              .map((table) => table.target);
          },
          lockfileTarget: targetNames.lockfile ?? "lockfile",
          hakariCheckTarget: targetNames["hakari-check"] ?? "hakari-check",
        },
        targetNames,
      ),
    })),
    targetNames,
  );
  const targets = applyTargetTables(
    projects.map((project, index) => ({ project, targets: named[index] })),
    discovery.workspaceRoot,
    targetNames,
  );
  return projects.map((project, index) => ({
    ...project,
    targets: Object.fromEntries(
      Object.entries(targets[index]).map(([name, target]) => [
        name,
        isInferredTest(target) ? separateReports(target) : target,
      ]),
    ),
    namedInputs: namedInputs(project, context, projectInputs[index]),
    warnings: projectWarnings(project, context),
    declaredPatterns: declared.get(project)?.patterns ?? [],
  }));
}

export function withWarningsInputs(
  projects: readonly CargoProject[],
  repositoryRoot: string,
  causes: ReadonlyMap<string, readonly string[]>,
): CargoProject[] {
  return projects.map((project) => ({
    ...project,
    namedInputs: {
      ...project.namedInputs,
      ...warningsInput(project.warnings, repositoryRoot, causes.get(project.root)),
    },
  }));
}

function inputSettings(
  settings: ProjectSettings,
  fileInputs: readonly InputDefinition[],
  strategy: WorkspaceStrategy | undefined,
): InputSettings {
  return {
    featureUnification: strategy?.featureUnification ?? "workspace-build",
    ...(strategy?.hakari === undefined
      ? {}
      : {
          hakari: {
            configFile: strategy.hakari.configFile,
            hackManifest: strategy.hakari.hackManifest,
          },
        }),
    testRunner: settings.workspace.testRunner,
    ...(settings.workspace.affectedTests ? { affectedTests: true } : {}),
    added: { envInputs: settings.envInputs, runtimeInputs: settings.runtimeInputs, fileInputs },
  };
}

// Named through the plugin package so Nx resolves it identically from every checkout.
export const versionActionsModule = `${pluginPackageName}/src/release/version-actions`;

// @mara implements REQ-RELEASE
export function projectNodes(projects: readonly CargoProject[]): CreateNodesResultArray {
  return projects.map((project) => [
    project.manifest,
    {
      projects: {
        [project.root]: {
          name: project.name,
          ...(project.settings.tags.length > 0 ? { tags: [...project.settings.tags] } : {}),
          ...(project.settings.implicitDependencies.length > 0
            ? { implicitDependencies: [...project.settings.implicitDependencies] }
            : {}),
          namedInputs: project.namedInputs,
          targets: project.targets,
          ...(project.pkg === undefined
            ? {}
            : { release: { version: { versionActions: versionActionsModule } } }),
          metadata: {
            [cargoMetadataKey]: {
              ...cargoMetadata(project),
              ...(project.warnings.length > 0 ? { warnings: project.warnings } : {}),
              ...(project.workspace.configurationWarnings.length > 0
                ? { configurationWarnings: project.workspace.configurationWarnings }
                : {}),
              ...toolWarnings(project),
            },
          },
        },
      },
    },
  ]);
}

// Keep machine-specific tool warnings in project metadata, out of the key.
function toolWarnings({ pkg, workspace }: CargoProject) {
  if (pkg === undefined) return {};
  const format = workspace.formattingWarnings?.get(pkg.manifest_path);
  const lint = workspace.lintWarnings?.get(pkg.manifest_path);
  return {
    ...(format === undefined ? {} : { formattingWarnings: [format] }),
    ...(lint?.always.length ? { lintWarnings: lint.always } : {}),
    ...(lint?.allTargets.length ? { allTargetsLintWarnings: lint.allTargets } : {}),
  };
}

const isInferredTest = (target: TargetConfiguration) =>
  target.executor === cargoExecutor && target.metadata?.[targetCargoMetadataKey]?.target === "test";
