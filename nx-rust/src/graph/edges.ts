import type {
  CreateDependenciesContext,
  DependencyType,
  RawProjectGraphDependency,
} from "@nx/devkit";
import { dirname, join, relative } from "node:path";
import type { CargoGraph } from "./projects";
import { memoizedRealPath } from "./real-path";
import { knownPackages, projectsReachedByPath } from "./reached-projects";
import { redirectedUses } from "./redirected-uses";

// Written out because the plugin does not load @nx/devkit at run time.
// Non-implicit edges are cached per source file by Nx, whereas crate edges
// also depend on `[workspace.dependencies]` and ignore files; implicit edges
// are always taken as returned.
const implicit = "implicit" as DependencyType.implicit;

// @mara implements REQ-DEPENDENCY-EDGES
// @mara implements REQ-CROSS-WORKSPACE-DEPS
// @mara implements ADR-ALL-DEP-KINDS
export function projectEdges(
  graph: CargoGraph,
  projects: CreateDependenciesContext["projects"],
): RawProjectGraphDependency[] {
  const { workspaceRoot } = graph.discovery;
  const nameByRoot = new Map(
    Object.entries(projects).map(([name, project]) => [project.root, name] as const),
  );
  const nameAt = (folder: string) => nameByRoot.get(relative(workspaceRoot, folder) || ".");
  const real = memoizedRealPath();
  const repositoryRoot = real(workspaceRoot);
  const nameByRealFolder = new Map<string, string>();
  for (const [name, project] of Object.entries(projects)) {
    const written = join(repositoryRoot, project.root);
    const folder = real(written);
    // A project rooted at the folder itself wins over one rooted at a link to it.
    if (!nameByRealFolder.has(folder) || folder === written) {
      nameByRealFolder.set(folder, name);
    }
  }
  const known = knownPackages(graph, real);
  const edges = new Map<string, RawProjectGraphDependency>();
  const add = (source: string | undefined, target: string | undefined) => {
    if (source !== undefined && target !== undefined && source !== target) {
      edges.set(JSON.stringify([source, target]), { source, target, type: implicit });
    }
  };
  for (const project of graph.projects) {
    const source = nameByRoot.get(project.root);
    if (project.pkg !== undefined) {
      for (const folder of projectsReachedByPath(
        project.pkg,
        (folder) => nameByRealFolder.has(folder),
        known,
        real,
      )) {
        add(source, nameByRealFolder.get(folder));
      }
    }
    if (project.isWorkspaceProject) {
      for (const member of project.workspace.report.packages) {
        add(source, nameAt(dirname(member.manifest_path)));
      }
    }
  }
  const roots = Object.values(projects).map((project) => project.root);
  for (const use of redirectedUses(graph, roots).projects) {
    if (use.edge && use.projectRoot !== undefined) {
      add(nameAt(dirname(use.member.manifest_path)), nameByRoot.get(use.projectRoot));
    }
  }
  return [...edges.values()];
}
