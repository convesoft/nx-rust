import { dirname, relative } from "node:path";
import type { CargoMetadata, CargoPackage } from "../cargo/metadata";
import type { CargoDiscovery } from "./discovery";
import { memoizedRealPath, toPosix } from "./real-path";

export interface PackageIndex {
  packages: Map<string, CargoPackage>;
  reports: Map<string, CargoMetadata>;
  real: (path: string) => string;
  folderOf: (pkg: CargoPackage) => string;
}

export function discoveryReports(
  discovery: Pick<CargoDiscovery, "workspaces" | "pathDependencyReports">,
): CargoMetadata[] {
  return [
    ...discovery.workspaces.map((workspace) => workspace.report),
    ...discovery.pathDependencyReports.map((entry) => entry.report),
  ];
}

export function indexPackages(
  reports: readonly CargoMetadata[],
  real: (path: string) => string = memoizedRealPath(),
): PackageIndex {
  const packages = new Map<string, CargoPackage>();
  const reportByFolder = new Map<string, CargoMetadata>();
  const folderOf = (pkg: CargoPackage) => real(dirname(pkg.manifest_path));
  for (const report of reports) {
    for (const pkg of report.packages) {
      const folder = folderOf(pkg);
      if (!packages.has(folder)) {
        packages.set(folder, pkg);
        reportByFolder.set(folder, report);
      }
    }
  }
  return { packages, reports: reportByFolder, real, folderOf };
}

export function reportMembers(report: CargoMetadata): CargoPackage[] {
  const ids = new Set(report.workspace_members);
  return report.packages.filter((pkg) => ids.has(pkg.id));
}

export function discoveredProjectRoots(
  discovery: Pick<CargoDiscovery, "workspaceRoot" | "workspaces">,
): string[] {
  return [
    ...new Set(
      discovery.workspaces.flatMap((workspace) => [
        ...workspace.members.map(
          (pkg) => toPosix(relative(discovery.workspaceRoot, dirname(pkg.manifest_path))) || ".",
        ),
        ...(workspace.rootManifestHanded ? [toPosix(workspace.root) || "."] : []),
      ]),
    ),
  ].sort();
}

export function walkPathFolders(
  seeds: Iterable<string>,
  known: ReadonlyMap<string, CargoPackage>,
  real: (path: string) => string,
  includeDev = true,
): string[] {
  const visited = new Set<string>();
  const queue: string[] = [];
  const enqueue = (folder: string) => {
    if (!visited.has(folder)) {
      visited.add(folder);
      queue.push(folder);
    }
  };
  for (const seed of seeds) {
    enqueue(seed);
  }
  while (queue.length > 0) {
    const folder = queue.shift() as string;
    for (const dependency of known.get(folder)?.dependencies ?? []) {
      if (typeof dependency.path === "string" && (includeDev || dependency.kind !== "dev")) {
        enqueue(real(dependency.path));
      }
    }
  }
  return [...visited];
}
