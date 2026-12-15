import { basename, isAbsolute, join, relative } from "node:path";
import { pushMap } from "../common";
import type { CargoMetadata, CargoPackage } from "../cargo/metadata";
import {
  DeclaredPattern,
  declaredFiles,
  knownCargoDirectories,
  pluginProjectRoots,
} from "./declared-files";
import { type CargoDiscovery, type CargoWorkspace, describeWorkspaces } from "./discovery";
import type { Input, InputDefinition } from "./inputs";
import { projectsReachedByPath } from "./reached-projects";
import { relativeInside } from "./real-path";
import type { RedirectedUses } from "./redirected-uses";
import { readCrateAddedInputs, readCrateFileInputs } from "./settings";
import { foldersNxSees } from "./visibility";
import {
  discoveryReports,
  indexPackages,
  type PackageIndex,
  reportMembers,
} from "./workspace-index";

export interface PathDependency {
  name: string;
  folder: string;
  seen: boolean;
  via: "path" | "redirection";
  workspaceManifest?: string;
  declared: InputDefinition[];
  added: InputDefinition[];
}

export interface CrateFolders {
  withoutProject: Map<string, PathDependency[]>;
  leftOutEdges: Map<string, PathDependency[]>;
  outsideWorkspace: Map<string, PathDependency[]>;
  allOutside: Map<CargoWorkspace, PathDependency[]>;
  problems: string[];
  patterns: DeclaredPattern[];
}

// @mara implements REQ-CROSS-WORKSPACE-DEPS
// @mara implements REQ-INPUT-FILES
export async function findCrateFolders(
  discovery: CargoDiscovery,
  redirections: RedirectedUses,
): Promise<CrateFolders> {
  const { projects: uses, workspaceFolders } = redirections;
  const { workspaceRoot } = discovery;
  const index = indexPackages(discoveryReports(discovery));
  const { packages: byRealFolder, reports: reportOf, real, folderOf } = index;
  const repositoryRoot = real(workspaceRoot);
  const withProject = new Set(
    discovery.workspaces.flatMap((workspace) => workspace.members.map(folderOf)),
  );
  const insideRepo = (folder: string) => {
    const rel = relativeInside(repositoryRoot, folder);
    return rel === "" ? "." : rel;
  };
  const declared = new Map<string, InputDefinition[]>();
  const added = new Map<string, InputDefinition[]>();
  const problems = new Set<string>();
  const patterns: DeclaredPattern[] = [];
  const projectRoots = pluginProjectRoots(discovery);
  const cargoDirectories = knownCargoDirectories(discovery);
  type Reached = { name: string; folder: string; via: PathDependency["via"] };
  const reached = new Map<string, Reached[]>();
  const leftOutEdges = new Map<string, PathDependency[]>();
  const behindLeftOut = new Map<string, Reached[]>();

  const cachedCrateInputs = (
    cache: Map<string, InputDefinition[]>,
    folder: string,
    compute: (pkg: CargoPackage, report: CargoMetadata) => InputDefinition[],
  ): InputDefinition[] => {
    const pkg = byRealFolder.get(folder);
    const report = reportOf.get(folder);
    if (pkg === undefined || report === undefined) {
      return [];
    }
    let inputs = cache.get(folder);
    if (inputs === undefined) {
      cache.set(folder, (inputs = compute(pkg, report)));
    }
    return inputs;
  };
  const addedOf = (folder: string) =>
    cachedCrateInputs(added, folder, (pkg, report) => {
      const found: string[] = [];
      const { envInputs, runtimeInputs } = readCrateAddedInputs(pkg, report, workspaceRoot, found);
      found.forEach((problem) => problems.add(problem));
      return [
        ...envInputs.map((env): InputDefinition => ({ env })),
        ...runtimeInputs.map((runtime): InputDefinition => ({ runtime })),
      ];
    });
  const declaredOf = (folder: string) =>
    cachedCrateInputs(declared, folder, (pkg, report) => {
      const found: string[] = [];
      const fileInputs = readCrateFileInputs(pkg, report, workspaceRoot, found);
      const workspace = { root: relative(workspaceRoot, report.workspace_root) || ".", report };
      const result = declaredFiles(fileInputs, workspace, workspaceRoot, {
        crate: pkg.name,
        projectRoots,
        cargoDirectories,
      });
      [...found, ...result.problems].forEach((problem) => problems.add(problem));
      patterns.push(...result.patterns);
      return result.filesets;
    });
  const ownWorkspaceManifest = (folder: string): string | undefined => {
    const report = reportOf.get(folder);
    if (report === undefined || real(report.workspace_root) === folder) {
      return undefined;
    }
    const path = insideRepo(real(join(report.workspace_root, "Cargo.toml")));
    return path === "." ? undefined : path;
  };

  for (const workspace of discovery.workspaces) {
    for (const crate of workspace.members) {
      reached.set(
        crate.manifest_path,
        reachedWithoutProject(crate, withProject, index).map((behind) => ({
          ...behind,
          via: "path",
        })),
      );
    }
  }
  for (const use of uses.filter((use) => !use.edge)) {
    const member = use.member.manifest_path;
    if (use.projectRoot !== undefined) {
      const crate = byRealFolder.get(use.folder);
      pushMap(leftOutEdges, member, {
        name: crate?.name ?? basename(use.folder),
        folder: use.projectRoot,
        seen: true,
        via: "redirection",
        workspaceManifest: ownWorkspaceManifest(use.folder),
        declared: declaredOf(use.folder),
        added: addedOf(use.folder),
      });
      for (const folder of (use.brings ?? []).slice(1)) {
        pushMap(behindLeftOut, member, {
          name: byRealFolder.get(folder)?.name ?? basename(folder),
          folder,
          via: "redirection",
        });
      }
      continue;
    }
    const pkg = use.reported ? byRealFolder.get(use.folder) : undefined;
    pushMap(reached, member, {
      name: pkg?.name ?? basename(use.folder),
      folder: use.folder,
      via: "redirection",
    });
    for (const behind of pkg === undefined ? [] : reachedWithoutProject(pkg, withProject, index)) {
      pushMap(reached, member, { ...behind, via: "redirection" });
    }
  }

  const outsideReached = new Map(
    discovery.workspaces.map((workspace) => [
      join(workspace.report.workspace_root, "Cargo.toml"),
      outsideCrates(workspace, workspaceFolders.get(workspace) ?? [], index),
    ]),
  );
  const locate = (crates: Map<string, Reached[]>) => {
    const found = new Map<string, (Reached & { inside?: string })[]>();
    for (const [manifest, list] of crates) {
      const seenFolders = new Set<string>();
      found.set(
        manifest,
        list.flatMap((crate) => {
          const folder = real(crate.folder);
          if (seenFolders.has(folder)) {
            return [];
          }
          seenFolders.add(folder);
          return [{ ...crate, folder, inside: insideRepo(folder) }];
        }),
      );
    }
    return found;
  };
  const located = locate(reached);
  const locatedBehind = locate(behindLeftOut);
  const locatedOutside = locate(outsideReached);
  const seen = await foldersNxSees(workspaceRoot, [
    ...new Set(
      [...located.values(), ...locatedBehind.values(), ...locatedOutside.values()]
        .flat()
        .map((crate) => crate.inside)
        .filter((path): path is string => path !== undefined),
    ),
  ]);
  const pathDependency = (crate: Reached & { inside?: string }): PathDependency => {
    const isSeen = crate.inside !== undefined && seen.has(crate.inside);
    return {
      name: crate.name,
      folder: crate.inside ?? crate.folder,
      seen: isSeen,
      via: crate.via,
      workspaceManifest: ownWorkspaceManifest(crate.folder),
      declared: isSeen ? declaredOf(crate.folder) : [],
      added: addedOf(crate.folder),
    };
  };
  const withoutProject = new Map(
    [...located].map(([manifest, crates]) => [manifest, crates.map(pathDependency)]),
  );
  for (const [manifest, crates] of locatedBehind) {
    crates.forEach((crate) => pushMap(leftOutEdges, manifest, pathDependency(crate)));
  }
  for (const [manifest, crates] of leftOutEdges) {
    const folders = new Set<string>();
    leftOutEdges.set(
      manifest,
      crates.filter((crate) => !folders.has(crate.folder) && Boolean(folders.add(crate.folder))),
    );
  }
  const useEdges = new Map<string, string[]>();
  for (const use of uses) {
    if (use.edge && use.projectRoot !== undefined) {
      pushMap(useEdges, use.member.manifest_path, use.folder);
    }
  }
  const edgesOf = new Map<string, string[]>();
  const outsideWorkspace = new Map<string, PathDependency[]>();
  const allOutside = new Map<CargoWorkspace, PathDependency[]>();
  for (const workspace of discovery.workspaces) {
    const rootManifest = join(workspace.report.workspace_root, "Cargo.toml");
    const crates = (locatedOutside.get(rootManifest) ?? []).map(pathDependency);
    allOutside.set(workspace, crates);
    for (const key of new Set([
      ...workspace.members.map((pkg) => pkg.manifest_path),
      rootManifest,
    ])) {
      if (crates.length === 0) {
        outsideWorkspace.set(key, []);
        continue;
      }
      const held = heldFolders(key, workspace, rootManifest);
      outsideWorkspace.set(
        key,
        crates.filter((crate) => !held.has(crate.folder)),
      );
    }
  }
  return {
    withoutProject,
    leftOutEdges,
    outsideWorkspace,
    allOutside,
    problems: [...problems],
    patterns,
  };

  // Folders already covered by `key`'s own inputs or transitively through its `^` edges.
  function heldFolders(key: string, workspace: CargoWorkspace, rootManifest: string): Set<string> {
    const held = new Set<string>((leftOutEdges.get(key) ?? []).map((crate) => crate.folder));
    const name = (folder: string) => insideRepo(folder) ?? folder;
    const start = workspace.members.filter(
      (pkg) => pkg.manifest_path === key || key === rootManifest,
    );
    const visited = new Set(start.map(folderOf));
    visited.forEach((folder) => held.add(name(folder)));
    const queue = [...start];
    while (queue.length > 0) {
      const pkg = queue.shift() as CargoPackage;
      (withoutProject.get(pkg.manifest_path) ?? []).forEach((crate) => held.add(crate.folder));
      let edges = edgesOf.get(pkg.manifest_path);
      if (edges === undefined) {
        edges = [
          ...projectsReachedByPath(pkg, (folder) => withProject.has(folder), byRealFolder, real),
          ...(useEdges.get(pkg.manifest_path) ?? []),
        ];
        edgesOf.set(pkg.manifest_path, edges);
      }
      for (const folder of edges) {
        if (!visited.has(folder)) {
          visited.add(folder);
          held.add(name(folder));
          const next = byRealFolder.get(folder);
          if (next !== undefined) {
            queue.push(next);
          }
        }
      }
    }
    return held;
  }
}

export function crateInputs(crate: PathDependency): Input[] {
  if (!crate.seen) {
    return crate.added;
  }
  const folder = crate.folder === "." ? "{workspaceRoot}" : `{workspaceRoot}/${crate.folder}`;
  return [
    `${folder}/**/*`,
    ...(crate.workspaceManifest === undefined
      ? []
      : [`{workspaceRoot}/${crate.workspaceManifest}`]),
    ...crate.declared,
    ...crate.added,
  ];
}

// @mara implements REQ-DIAGNOSTICS
export function unseenPathDependencyWarning(
  dependency: PathDependency,
  recipient: { crate: string; manifest: string } | { workspace: CargoWorkspace },
): string {
  const outside = isAbsolute(dependency.folder);
  const reason = outside
    ? "it lies outside the repository"
    : ".gitignore or .nxignore leaves it out";
  const remedy = outside
    ? "Move the crate into the repository"
    : `Stop ignoring ${dependency.folder}`;
  const how =
    dependency.via === "path"
      ? "depends by path on"
      : "may use, through a [patch], [replace] or paths entry,";
  const shared = "workspace" in recipient;
  const subject = shared
    ? `a member of ${describeWorkspaces([recipient.workspace.root])}`
    : `the crate "${recipient.crate}" (${recipient.manifest})`;
  const table = shared
    ? `[workspace.metadata.nx] of ${recipient.workspace.rootManifest}`
    : `[package.metadata.nx] of ${recipient.manifest}`;
  return [
    `nx-rust: ${subject} ${how} "${dependency.name}" in ${dependency.folder}. Nx cannot see its files because ${reason}.`,
    shared
      ? "Changes there can affect features across the workspace, so Nx can restore stale results for any member or the workspace's doc target."
      : `Nx can restore stale results for "${recipient.crate}" and its dependents.`,
    shared && recipient.workspace.members.length === 0
      ? `${remedy}, or add a runtime input to the workspace's doc target in ${recipient.workspace.rootManifest} that changes with the dependency's files.`
      : `${remedy}, or add a command whose output changes with its files to runtimeInputs in ${table}.`,
  ].join(" ");
}

function reachedWithoutProject(
  crate: CargoPackage,
  withProject: ReadonlySet<string>,
  { packages: known, real, folderOf }: PackageIndex,
): { name: string; folder: string }[] {
  const reached: { name: string; folder: string }[] = [];
  const visited = new Set<string>([folderOf(crate)]);
  const queue = [crate];
  while (queue.length > 0) {
    const current = queue.shift() as CargoPackage;
    for (const dependency of current.dependencies) {
      if (typeof dependency.path !== "string") {
        continue;
      }
      const folder = real(dependency.path);
      if (visited.has(folder) || withProject.has(folder)) {
        continue;
      }
      visited.add(folder);
      const pkg = known.get(folder);
      reached.push({ name: pkg?.name ?? dependency.name, folder });
      if (pkg !== undefined) {
        queue.push(pkg);
      }
    }
  }
  return reached;
}

function outsideCrates(
  workspace: CargoWorkspace,
  redirectedFolders: readonly string[],
  { packages: known, real, folderOf }: PackageIndex,
): { name: string; folder: string; via: PathDependency["via"] }[] {
  const members = reportMembers(workspace.report);
  const reached: { name: string; folder: string; via: PathDependency["via"] }[] = [];
  const visited = new Set(members.map(folderOf));
  const queue: { pkg: CargoPackage; via: PathDependency["via"] }[] = [];
  const reach = (folder: string, name: string, via: PathDependency["via"]) => {
    if (visited.has(folder)) {
      return;
    }
    visited.add(folder);
    const pkg = known.get(folder);
    reached.push({ name: pkg?.name ?? name, folder, via });
    if (pkg !== undefined) {
      queue.push({ pkg, via });
    }
  };
  for (const member of members) {
    for (const dependency of member.dependencies) {
      if (typeof dependency.path === "string") {
        reach(real(dependency.path), dependency.name, "path");
      }
    }
  }
  redirectedFolders.forEach((folder) => reach(folder, basename(folder), "redirection"));
  while (queue.length > 0) {
    const { pkg, via } = queue.shift() as { pkg: CargoPackage; via: PathDependency["via"] };
    for (const dependency of pkg.dependencies) {
      if (typeof dependency.path === "string" && dependency.kind !== "dev") {
        reach(real(dependency.path), dependency.name, via);
      }
    }
  }
  return reached;
}
