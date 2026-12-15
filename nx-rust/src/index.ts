import type {
  CreateDependenciesContext,
  CreateMetadataContext,
  CreateNodes,
  ProjectGraph,
  ProjectsMetadata,
  RawProjectGraphDependency,
} from "@nx/devkit";
import { checkNxOnLoad } from "./compatibility/nx-version";
import { postTasksExecution, preTasksExecution } from "./executors/nx-command";
import { cargoMetadataKey, failOnNameCollisions } from "./graph/collisions";
import { failOnUncoveredProjectFolders } from "./graph/declared-files";
import { projectEdges } from "./graph/edges";
import { nxSegmentMatcher } from "./graph/nx-glob";
import { failOnPluginVersionOption } from "./graph/plugin-version";
import { entryRegistration, Registration } from "./graph/registration";
import { failOnTargetDefaults } from "./graph/target-defaults";
import {
  failOnAffectedTestsOption,
  failOnCachedPublish,
  failOnReplacedWorkspaceChecks,
} from "./graph/target-tables";

// Called as a method of Nx's per-entry plugin copy (`this`), which `entryRegistration` uses to locate the entry.
// @mara implements REQ-DEPENDENCY-EDGES
// @mara implements REQ-TARGET-DEFAULT-GUARD
function createDependencies(
  this: unknown,
  options: unknown,
  context: CreateDependenciesContext,
): RawProjectGraphDependency[] | Promise<RawProjectGraphDependency[]> {
  const registration = entryRegistration(this, "createDependencies", options);
  const graph = registration.graphForDependencies(context.workspaceRoot);
  if (graph === undefined) return [];
  failOnNameCollisions(graph, context);
  failOnUncoveredProjectFolders(
    graph.declaredPatterns ?? [],
    context.projects,
    nxSegmentMatcher(context.workspaceRoot),
  );
  failOnAffectedTestsOption(graph, context.projects);
  failOnReplacedWorkspaceChecks(graph, context.projects);
  const edges = projectEdges(graph, context.projects);
  return failOnPluginVersionOption(graph, context, this)
    .then(() => failOnTargetDefaults(graph, context, this, edges))
    .then((warnings) => {
      failOnCachedPublish(graph, context.projects);
      registration.recordTargetWarnings(context.workspaceRoot, warnings);
      return edges;
    });
}

// Attaches `createDependencies` target warnings to project metadata (out of task keys) so executors print them.
// @mara implements REQ-DIAGNOSTICS
function createMetadata(
  this: unknown,
  _graph: ProjectGraph,
  options: unknown,
  context: CreateMetadataContext,
): ProjectsMetadata {
  const metadata: ProjectsMetadata = {};
  const registration = entryRegistration(this, "createMetadata", options);
  for (const [project, targetWarnings] of registration.targetWarnings(context.workspaceRoot)) {
    metadata[project] = {
      metadata: { [cargoMetadataKey]: { targetWarnings } } as ProjectsMetadata[string]["metadata"],
    };
  }
  return metadata;
}

// `createNodes` is a getter because Nx copies the module's properties once per `nx.json` entry;
// each entry gets its own Registration, and reading it on load triggers `checkNxOnLoad` even if no hook runs.
// @mara implements REQ-INFERRED-PROJECTS
const plugin = {
  get createNodes(): CreateNodes {
    checkNxOnLoad();
    return new Registration().createNodes;
  },
  createDependencies,
  createMetadata,
  preTasksExecution,
  postTasksExecution,
};

export = plugin;
