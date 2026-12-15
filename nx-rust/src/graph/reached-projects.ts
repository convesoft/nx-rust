import { dirname } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import type { CargoGraph } from "./projects";
import { discoveryReports, indexPackages } from "./workspace-index";

export function knownPackages(
  graph: CargoGraph,
  realPath: (path: string) => string,
): Map<string, CargoPackage> {
  return indexPackages(discoveryReports(graph.discovery), realPath).packages;
}

// @mara implements REQ-DEPENDENCY-EDGES
export function projectsReachedByPath(
  crate: CargoPackage,
  hasProject: (folder: string) => boolean,
  known: ReadonlyMap<string, CargoPackage>,
  realPath: (path: string) => string,
): string[] {
  return reachedProjects(crate, true, hasProject, known, realPath);
}

export function projectsBehindDependency(
  crate: CargoPackage,
  hasProject: (folder: string) => boolean,
  known: ReadonlyMap<string, CargoPackage>,
  realPath: (path: string) => string,
): string[] {
  return reachedProjects(crate, false, hasProject, known, realPath);
}

// Walks through project-less path crates, stopping at crates that have an Nx project.
// Cargo only builds dev-dependencies of the crate being tested, never of transitive dependencies.
function reachedProjects(
  crate: CargoPackage,
  ownDevDependencies: boolean,
  hasProject: (folder: string) => boolean,
  known: ReadonlyMap<string, CargoPackage>,
  realPath: (path: string) => string,
): string[] {
  const reached: string[] = [];
  const visited = new Set<string>([realPath(dirname(crate.manifest_path))]);
  const queue = [crate];
  while (queue.length > 0) {
    const pkg = queue.shift() as CargoPackage;
    const devDependencies = pkg === crate && ownDevDependencies;
    for (const dependency of pkg.dependencies) {
      if (typeof dependency.path !== "string" || (!devDependencies && dependency.kind === "dev")) {
        continue;
      }
      const folder = realPath(dependency.path);
      if (visited.has(folder)) {
        continue;
      }
      visited.add(folder);
      if (hasProject(folder)) {
        reached.push(folder);
        continue;
      }
      const next = known.get(folder);
      if (next !== undefined) {
        queue.push(next);
      }
    }
  }
  return reached;
}
