import type { CreateDependenciesContext, ProjectConfiguration } from "@nx/devkit";
import { basename, dirname } from "node:path";
import { compareText, pushMap } from "../common";
import type { CargoGraph, CargoProject } from "./projects";

export const cargoMetadataKey = "cargo";

export interface ProjectCargoMetadata {
  projectName: string;
  manifest: string;
  workspaceManifest: string;
  packageName?: string;
  nameOverride?: true;
  warnings?: string[];
  /** Unhashed Cargo configuration warnings repeated at task start. */
  configurationWarnings?: string[];
  formattingWarnings?: string[];
  lintWarnings?: string[];
  allTargetsLintWarnings?: string[];
  targetWarnings?: TargetWarning[];
  featureUnification?: "hakari" | "cargo" | "workspace-build";
  hakariPlatforms?: string[];
  hakariPackage?: string;
}

export interface TargetWarning {
  target: string;
  warning: string;
}

export function cargoMetadata(project: CargoProject): ProjectCargoMetadata {
  return {
    projectName: project.name,
    manifest: project.manifest,
    workspaceManifest: project.workspace.rootManifest,
    ...(project.pkg === undefined ? {} : { packageName: project.pkg.name }),
    ...(project.pkg !== undefined && project.settings.name !== undefined
      ? { nameOverride: true }
      : {}),
    ...(project.strategy === undefined
      ? {}
      : { featureUnification: project.strategy.featureUnification }),
    ...(project.strategy?.hakari === undefined
      ? {}
      : {
          hakariPlatforms: [...project.strategy.hakari.platforms],
          hakariPackage: project.strategy.hakari.hackPackage,
        }),
  };
}

// Reports a collision only when every holder is a plugin project visible to this
// entry (with at most one project from another entry) so Nx's own error stands
// alone for mixed collisions and at most one entry reports a cross-entry clash.
// @mara implements REQ-PROJECT-NAMES
export function failOnNameCollisions(
  graph: CargoGraph,
  context: Pick<CreateDependenciesContext, "projects" | "fileMap">,
): void {
  const { projects, fileMap } = context;
  const nameByRoot = new Map(
    Object.entries(projects).map(([name, project]) => [project.root, name] as const),
  );
  const fileOwners = lazyFileOwners(graph, fileMap.projectFileMap);
  const holders = new Map<string, CargoProject[]>();
  for (const project of graph.projects) {
    const held = nameByRoot.get(project.root) ?? fileOwners().get(project.manifest);
    if (held === project.name) {
      pushMap(holders, held, project);
    }
  }
  const collisions: Collision[] = [];
  for (const [name, own] of holders) {
    const listed = projects[name];
    const named = own.map(cargoMetadata);
    const roots = own.map((project) => project.root);
    let acrossEntries = false;
    if (listed !== undefined && !roots.includes(listed.root)) {
      const theirs = cargoMetadataOf(listed);
      if (theirs?.projectName !== name || own.length > 1) {
        continue;
      }
      named.push(theirs);
      roots.push(listed.root);
      acrossEntries = true;
    }
    if (named.length > 1 && !heldElsewhere(fileMap.projectFileMap[name] ?? [], roots)) {
      collisions.push({ name, named, acrossEntries });
    }
  }
  if (collisions.length > 0) {
    throw new Error(collisionMessage(collisions));
  }
}

interface Collision {
  name: string;
  named: ProjectCargoMetadata[];
  acrossEntries: boolean;
}

function lazyFileOwners(
  graph: CargoGraph,
  projectFileMap: CreateDependenciesContext["fileMap"]["projectFileMap"],
): () => Map<string, string> {
  let owners: Map<string, string> | undefined;
  return () => {
    if (owners === undefined) {
      const manifests = new Set(graph.projects.map((project) => project.manifest));
      owners = new Map();
      for (const [name, files] of Object.entries(projectFileMap)) {
        for (const { file } of files) {
          if (manifests.has(file)) {
            owners.set(file, name);
          }
        }
      }
    }
    return owners;
  };
}

function heldElsewhere(files: readonly { file: string }[], roots: readonly string[]): boolean {
  const inside = (file: string, root: string) =>
    root === "." || file === root || file.startsWith(`${root}/`);
  return files.some(
    ({ file }) =>
      !roots.some((root) => inside(file, root)) ||
      (basename(file) === "project.json" && !roots.includes(dirname(file))),
  );
}

export function cargoMetadataOf(
  project: Pick<ProjectConfiguration, "metadata">,
): ProjectCargoMetadata | undefined {
  const value = project.metadata?.[cargoMetadataKey] as Partial<ProjectCargoMetadata> | undefined;
  return typeof value?.projectName === "string" &&
    typeof value.manifest === "string" &&
    typeof value.workspaceManifest === "string"
    ? (value as ProjectCargoMetadata)
    : undefined;
}

function collisionMessage(collisions: readonly Collision[]): string {
  return collisions
    .map(({ name, named, acrossEntries }) =>
      [
        `nx-rust would give ${named.length} projects the name "${name}", and Nx needs every project name to be unique:`,
        ...[...named]
          .sort((a, b) => compareText(a.manifest, b.manifest))
          .map((project) => `- ${describeProject(project)}: ${remedy(project)}`),
        ...(acrossEntries
          ? ["The projects come from two entries of @convesoft/nx-rust in nx.json."]
          : []),
        "nx-rust never renames a project on its own. Rename all of them but one.",
      ].join("\n"),
    )
    .join("\n\n");
}

function describeProject(project: ProjectCargoMetadata): string {
  return project.packageName === undefined
    ? `the workspace project of the Cargo workspace in ${project.manifest}`
    : `the crate ${project.packageName} in ${project.manifest}`;
}

function remedy(project: ProjectCargoMetadata): string {
  if (project.packageName === undefined) {
    return "set `name` under [workspace.metadata.nx.project] in that manifest.";
  }
  if (project.nameOverride === true) {
    return "change `name` under [package.metadata.nx] in that manifest.";
  }
  return `set \`name\` under [package.metadata.nx] in that manifest, or \`namePrefix\` under [workspace.metadata.nx] in ${project.workspaceManifest} for every member of its workspace.`;
}
