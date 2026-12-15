import type { ProjectConfiguration } from "@nx/devkit";
import { foldedFileName, isWasmArtifact } from "../graph/artifact-names";
import { type TargetCargoMetadata, targetCargoMetadataKey } from "../graph/targets";

export interface CachedTask {
  task: string;
  project: string;
  target: "build" | "doc" | "test";
}

export interface SharedArtifact {
  other: string;
  file: string;
  directory: string;
  otherDirectory: string;
}

/**
 * Runtime collision check across the full project graph for targets graph creation could not see
 * together (e.g. a wrapper loading another copy of the plugin).
 */
// @mara implements REQ-CACHE-OUTPUTS
export function sharedArtifact(
  projects: Readonly<Record<string, ProjectConfiguration>>,
  cached: CachedTask,
): SharedArtifact | undefined {
  const kind = cached.target === "doc" ? "doc" : "build";
  const source = cargoTargets(projects[cached.project]).find(
    (t) => t.metadata.target === kind,
  )?.metadata;
  const directory = source?.artifactDirectory;
  if (!source || directory === undefined) return undefined;
  const names = new Map(
    (cached.target === "doc"
      ? []
      : artifactFiles(source).filter(({ file, binary, declared }) =>
          cached.target === "test" ? binary && !isWasmArtifact(file) : declared || binary,
        )
    ).map((file) => [foldedFileName(file.file), file.file]),
  );
  if (cached.target !== "doc" && names.size === 0) return undefined;
  for (const [name, project] of Object.entries(projects)) {
    if (name === cached.project) continue;
    for (const { name: targetName, metadata } of cargoTargets(project)) {
      const otherDirectory = metadata.artifactDirectory;
      if (
        metadata.target !== kind ||
        otherDirectory === undefined ||
        !nested(directory, otherDirectory)
      ) {
        continue;
      }
      const other = `${name}:${targetName}`;
      if (kind === "doc") return { other, file: "doc", directory, otherDirectory };
      const shared = artifactFiles(metadata).find((f) => names.has(foldedFileName(f.file)));
      if (shared) {
        return {
          other,
          file: names.get(foldedFileName(shared.file)) as string,
          directory,
          otherDirectory,
        };
      }
    }
  }
  return undefined;
}

export function sharedArtifactMessage(cached: CachedTask, shared: SharedArtifact): string {
  const { task } = cached;
  const where =
    shared.directory === shared.otherDirectory
      ? `the same artifact directory, ${shared.directory}`
      : `the artifact directory ${shared.otherDirectory}, which lies inside ${task}'s, ${shared.directory}, or holds it`;
  const unseen = `@convesoft/nx-rust left ${task} cached because it did not see ${shared.other} when it created the graph, as can happen when a wrapper loads another copy of the plugin. The task does not run, so that Nx stores no result for it.`;
  if (cached.target === "doc") {
    return [
      `${task}: ${shared.other} has ${where}, so that restoring one workspace's doc folder from the cache could delete or replace files of the other.`,
      unseen,
      `Give each Cargo workspace an artifact directory of its own, none inside another, with build.target-dir in its .cargo/config.toml, or register both workspaces through one installation of the plugin, which then leaves both doc targets uncached.`,
    ].join("\n");
  }
  const harm =
    cached.target === "test"
      ? "the tests could run the other crate's executable"
      : `a result stored for ${task} could hold the other crate's file`;
  return [
    `${task}: ${shared.other} writes ${shared.file} into ${where}, where cargo keeps one file for both crates, that of the one it built last, so that ${harm}.`,
    unseen,
    `Give one of the binaries another name, with the name key of its [[bin]] table in Cargo.toml, or for a library of its [lib] table, or register both Cargo workspaces through one installation of the plugin, which then leaves both builds uncached.`,
  ].join("\n");
}

function cargoTargets(
  project: ProjectConfiguration | undefined,
): { name: string; metadata: TargetCargoMetadata }[] {
  return Object.entries(project?.targets ?? {}).flatMap(([name, target]) => {
    const metadata = target?.metadata?.[targetCargoMetadataKey] as
      | Partial<TargetCargoMetadata>
      | undefined;
    return typeof metadata?.target === "string"
      ? [{ name, metadata: metadata as TargetCargoMetadata }]
      : [];
  });
}

// Fall back to `records.binaries` when reading a graph built by an older plugin version.
function artifactFiles(
  metadata: TargetCargoMetadata,
): { file: string; binary: boolean; declared: boolean }[] {
  if (Array.isArray(metadata.artifactFiles)) {
    return metadata.artifactFiles
      .filter((f) => typeof f?.file === "string")
      .map((f) => ({ file: f.file, binary: f.kind === "binary", declared: f.declared === true }));
  }
  const binaries = Array.isArray(metadata.records?.binaries) ? metadata.records.binaries : [];
  return binaries
    .filter((b) => typeof b?.name === "string")
    .map((b) => ({ file: b.name, binary: true, declared: true }));
}

function nested(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => foldedFileName(path.replace(/\/+$/, "")));
  return x === y || x === "." || y === "." || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}
