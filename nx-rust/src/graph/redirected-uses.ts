import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { pushMap } from "../common";
import type { CargoDependency, CargoPackage } from "../cargo/metadata";
import type { Redirection } from "../cargo/redirections";
import { satisfies } from "../cargo/version-req";
import type { CargoWorkspace } from "./discovery";
import type { CargoGraph } from "./projects";
import { projectsBehindDependency, projectsReachedByPath } from "./reached-projects";
import { discoveryReports, indexPackages, type PackageIndex } from "./workspace-index";

export interface RedirectedUse {
  member: CargoPackage;
  workspace: CargoWorkspace;
  folder: string;
  projectRoot?: string;
  reported: boolean;
  kind: "direct" | "possible" | "assumed";
  edge: boolean;
  brings?: string[];
}

export interface RedirectedUses {
  projects: RedirectedUse[];
  workspaceFolders: Map<CargoWorkspace, string[]>;
}

type Resolver = (dependency: CargoDependency) => CargoPackage[];

interface Target {
  folder: string;
  projectRoot?: string;
  pkg?: CargoPackage;
  redirections: Redirection[];
}

const strength: Record<RedirectedUse["kind"], number> = { assumed: 0, possible: 1, direct: 2 };
const cratesIo = "https://github.com/rust-lang/crates.io-index";
const pair = (from: string, to: string) => JSON.stringify([from, to]);

// Resolves `[patch]`/`[replace]`/`paths` uses and eliminates false cycles:
// - Direct uses always keep edges (including real cycles).
// - Possible/assumed uses drop edges that would close a cycle with real normal/build deps.
// - Mutual possible uses drop both edges (Cargo can have at most one direction).
// - Assumed uses (weakest, from unreported path crates) yield to any opposite edge.
// - Left-out edges to projects carry `brings` (their normal/build closure stopping at member).
// @mara implements REQ-DEPENDENCY-EDGES
// @mara implements REQ-INPUT-FILES
export function redirectedUses(graph: CargoGraph, projectRoots: readonly string[]): RedirectedUses {
  const { workspaceRoot } = graph.discovery;
  const reports = discoveryReports(graph.discovery);
  const index = indexPackages(reports);
  const { packages: known, real, folderOf } = index;
  // Virtual workspace roots hold no crate even when they have a workspace project.
  const virtualRoots = new Set(
    reports.map((report) => real(report.workspace_root)).filter((folder) => !known.has(folder)),
  );
  const rootByFolder = new Map<string, string>();
  for (const root of projectRoots) {
    const folder = real(join(workspaceRoot, root));
    if (!rootByFolder.has(folder)) {
      rootByFolder.set(folder, root);
    }
  }
  const uses: RedirectedUse[] = [];
  const workspaceFolders = new Map<CargoWorkspace, string[]>();
  const resolvers = new Map<CargoWorkspace, Resolver>();
  for (const workspace of graph.discovery.workspaces) {
    if (workspace.redirections.length > 0) {
      const found = workspaceUses(workspace, index, rootByFolder, virtualRoots);
      uses.push(...found.uses);
      workspaceFolders.set(workspace, found.folders);
      resolvers.set(workspace, found.resolved);
    }
  }
  // An assumed use yields to every other edge in the opposite direction.
  const edges = new Set(
    uses.filter((use) => use.edge).map((use) => pair(folderOf(use.member), use.folder)),
  );
  const hasProject = (folder: string) => rootByFolder.has(folder);
  for (const use of uses) {
    const pkg = known.get(use.folder);
    if (
      use.kind === "assumed" &&
      use.edge &&
      (edges.has(pair(use.folder, folderOf(use.member))) ||
        (pkg !== undefined &&
          projectsReachedByPath(pkg, hasProject, known, real).includes(folderOf(use.member))))
    ) {
      use.edge = false;
    }
  }
  for (const use of uses) {
    if (!use.edge && use.projectRoot !== undefined) {
      use.brings = broughtFolders(
        use.folder,
        folderOf(use.member),
        index,
        resolvers.get(use.workspace) as Resolver,
      );
    }
  }
  return { projects: uses, workspaceFolders };
}

// Normal/build closure of `folder` in place of a left-out edge, stopping at `member`
// so a cycle cannot pull in crates that depend on `member`.
function broughtFolders(
  folder: string,
  member: string,
  { packages: known, real, folderOf }: PackageIndex,
  resolved: Resolver,
): string[] {
  const folders = [folder];
  const visited = new Set<string>([member, folder]);
  const start = known.get(folder);
  const queue = start === undefined ? [] : [start];
  while (queue.length > 0) {
    const pkg = queue.shift() as CargoPackage;
    for (const dependency of pkg.dependencies) {
      if (dependency.kind === "dev") {
        continue;
      }
      const next =
        typeof dependency.path === "string"
          ? [real(dependency.path)]
          : resolved(dependency).map(folderOf);
      for (const reached of next) {
        if (visited.has(reached)) {
          continue;
        }
        visited.add(reached);
        folders.push(reached);
        const behind = known.get(reached);
        if (behind !== undefined) {
          queue.push(behind);
        }
      }
    }
  }
  return folders;
}

function workspaceUses(
  workspace: CargoWorkspace,
  index: PackageIndex,
  rootByFolder: Map<string, string>,
  virtualRoots: ReadonlySet<string>,
): { uses: RedirectedUse[]; resolved: Resolver; folders: string[] } {
  const { packages: known, real, folderOf } = index;
  const targets = redirectedCrates(workspace, index, rootByFolder, virtualRoots);
  const byName = new Map<string, Target[]>();
  for (const target of targets.values()) {
    if (target.pkg) {
      pushMap(byName, target.pkg.name, target);
    }
  }
  const resolved: Resolver = (dependency) => {
    if (typeof dependency.path === "string") {
      const pkg = known.get(real(dependency.path));
      return pkg ? [pkg] : [];
    }
    return (byName.get(dependency.name) ?? [])
      .filter((target) => redirects(target, dependency))
      .map((target) => target.pkg as CargoPackage);
  };
  const hasProject = (folder: string) => rootByFolder.has(folder);
  const behind = new Map<string, string[]>();
  for (const target of targets.values()) {
    if (target.projectRoot === undefined && target.pkg !== undefined) {
      behind.set(target.folder, projectsBehindDependency(target.pkg, hasProject, known, real));
    }
  }
  const projectMembers = new Set(workspace.members.map(folderOf));
  const uses: RedirectedUse[] = [];
  let mayRedirect = false;
  for (const member of workspace.report.packages) {
    const own = folderOf(member);
    const external = reachesExternal(member, index);
    if (external === undefined) {
      continue;
    }
    mayRedirect = true;
    if (!projectMembers.has(own)) {
      continue;
    }
    const direct = new Set<string>();
    // Direct redirected crates reached without crossing another workspace member.
    walkResolved(member, true, resolved, folderOf, (folder, redirected) => {
      if (redirected && targets.has(folder)) {
        direct.add(folder);
      }
      return !projectMembers.has(folder);
    });
    const used = new Map<string, Omit<RedirectedUse, "edge">>();
    const use = (folder: string, kind: RedirectedUse["kind"], projectRoot: string | undefined) => {
      const earlier = used.get(folder);
      if (folder !== own && (earlier === undefined || strength[kind] > strength[earlier.kind])) {
        used.set(folder, {
          member,
          workspace,
          folder,
          projectRoot,
          reported: known.has(folder),
          kind,
        });
      }
    };
    for (const target of targets.values()) {
      if (target.folder === own) {
        continue;
      }
      const kind = direct.has(target.folder) ? "direct" : external;
      use(target.folder, kind, target.projectRoot);
      for (const folder of behind.get(target.folder) ?? []) {
        use(folder, kind, rootByFolder.get(folder));
      }
    }
    for (const found of used.values()) {
      const pkg = known.get(found.folder);
      let cycle = false;
      if (found.kind !== "direct" && pkg !== undefined) {
        walkResolved(pkg, false, resolved, folderOf, (folder) =>
          folder === own ? ((cycle = true), "stop") : true,
        );
      }
      uses.push({ ...found, edge: found.projectRoot !== undefined && !cycle });
    }
  }
  // Drop both edges for two crates that only possibly use each other.
  const possible = new Set(
    uses
      .filter((use) => use.kind === "possible" && use.edge)
      .map((use) => pair(folderOf(use.member), use.folder)),
  );
  for (const use of uses) {
    if (
      use.kind === "possible" &&
      use.edge &&
      possible.has(pair(use.folder, folderOf(use.member)))
    ) {
      use.edge = false;
    }
  }
  return { uses, resolved, folders: mayRedirect ? [...targets.keys()] : [] };
}

function redirectedCrates(
  workspace: CargoWorkspace,
  { packages: known, real }: PackageIndex,
  rootByFolder: Map<string, string>,
  virtualRoots: ReadonlySet<string>,
): Map<string, Target> {
  const targets = new Map<string, Target>();
  const add = (folder: string, redirection: Redirection) => {
    const target = targets.get(folder) ?? {
      folder,
      projectRoot: rootByFolder.get(folder),
      pkg: known.get(folder),
      redirections: [],
    };
    target.redirections.push(redirection);
    targets.set(folder, target);
  };
  for (const redirection of workspace.redirections) {
    const folder = real(redirection.folder);
    if (redirection.table !== "paths") {
      if (existsSync(join(folder, "Cargo.toml"))) {
        add(folder, redirection);
      }
      continue;
    }
    if (!existsSync(folder)) {
      continue;
    }
    const crates = [
      ...new Set([
        ...[...new Set([...known.keys(), ...rootByFolder.keys()])].filter(
          (candidate) =>
            (candidate === folder || candidate.startsWith(folder + sep)) &&
            !virtualRoots.has(candidate) &&
            existsSync(join(candidate, "Cargo.toml")),
        ),
        ...(workspace.pathsCrates?.get(redirection.folder) ?? []),
      ]),
    ];
    for (const crate of crates.length > 0 ? crates : [folder]) {
      add(crate, redirection);
    }
  }
  return targets;
}

function redirects(target: Target, dependency: CargoDependency): boolean {
  return (
    target.pkg !== undefined &&
    dependency.name === target.pkg.name &&
    target.redirections.some((redirection) => appliesTo(redirection, dependency)) &&
    satisfies(dependency.req, target.pkg.version) === true
  );
}

function appliesTo(redirection: Redirection, dependency: CargoDependency): boolean {
  const source = dependency.source;
  if (source === null) {
    return false;
  }
  if (redirection.table === "paths") {
    return true;
  }
  const url =
    redirection.table === "patch"
      ? redirection.key === "crates-io"
        ? cratesIo
        : redirection.key?.includes("://")
          ? redirection.key
          : undefined
      : (redirection.key ?? "").includes("#")
        ? (redirection.key ?? "").slice(0, (redirection.key ?? "").indexOf("#"))
        : cratesIo;
  if (url === undefined) {
    return false;
  }
  const stripped = source.replace(/^(git|registry|sparse)\+/, "").replace(/[?#].*$/, "");
  const normal = (value: string) =>
    value === "https://index.crates.io/" || value === "https://index.crates.io"
      ? cratesIo
      : value.replace(/\/+$/, "").replace(/\.git$/, "");
  return normal(stripped) === normal(url);
}

function walkResolved(
  start: CargoPackage,
  ownDev: boolean,
  resolved: Resolver,
  folderOf: (pkg: CargoPackage) => string,
  onEdge: (folder: string, redirected: boolean) => boolean | "stop",
): void {
  const visited = new Set<string>([folderOf(start)]);
  const queue = [start];
  while (queue.length > 0) {
    const pkg = queue.shift() as CargoPackage;
    for (const dependency of pkg.dependencies) {
      if (dependency.kind === "dev" && !(ownDev && pkg === start)) {
        continue;
      }
      const redirected = typeof dependency.path !== "string";
      for (const next of resolved(dependency)) {
        const folder = folderOf(next);
        const action = onEdge(folder, redirected);
        if (action === "stop") {
          return;
        }
        if (action && !visited.has(folder)) {
          visited.add(folder);
          queue.push(next);
        }
      }
    }
  }
}

// `possible` if a registry/git dep is reached, `assumed` if an unreported path crate is reached.
export function reachesExternal(
  member: CargoPackage,
  { packages: known, real, folderOf }: PackageIndex,
): "possible" | "assumed" | undefined {
  const visited = new Set<string>([folderOf(member)]);
  const queue = [member];
  let unreported = false;
  while (queue.length > 0) {
    const pkg = queue.shift() as CargoPackage;
    for (const dependency of pkg.dependencies) {
      if (pkg !== member && dependency.kind === "dev") {
        continue;
      }
      if (typeof dependency.path !== "string") {
        return "possible";
      }
      const next = known.get(real(dependency.path));
      if (next === undefined) {
        unreported = true;
      } else if (!visited.has(folderOf(next))) {
        visited.add(folderOf(next));
        queue.push(next);
      }
    }
  }
  return unreported ? "assumed" : undefined;
}
