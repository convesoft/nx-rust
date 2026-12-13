import { isAbsolute, join, normalize, relative, sep } from "node:path";
import type { ExecutorContext, Task } from "@nx/devkit";
import { loadNxNative, type MatchGlobPaths } from "../compatibility/nx-bridge";
import { literalSegment } from "../graph/nx-glob";
import { leavesFolder, physicalPath } from "../graph/real-path";
import { type TargetCargoMetadata, targetCargoMetadataKey } from "../graph/targets";
import { profileFolder } from "./build-records";

/** Resolved Nx outputs of one build, relative to the repository. */
export interface BuildOutputs {
  owner: string;
  outputs: string[];
  literals: string[];
  matches(paths: string[]): boolean[] | { problem: string };
  artifacts: string[];
}

/** A writer can have outputs even when Nx does not cache it. */
// @mara implements ADR-STAGED-BUILDS
export function buildOutputs(
  task: Task,
  context: ExecutorContext,
  match?: MatchGlobPaths,
): BuildOutputs | undefined {
  const { project, target, configuration } = task.target;
  const config = context.projectGraph?.nodes[project]?.data.targets?.[target];
  const metadata: TargetCargoMetadata | undefined = config?.metadata?.[targetCargoMetadataKey];
  if (metadata?.target !== "build" || !task.outputs?.length) {
    return undefined;
  }
  const outputs = task.outputs.flatMap((output) => {
    const negated = isExclusion(output);
    const path = negated ? output.slice(1) : output;
    const inside = repositoryPath(path, context.root);
    return inside === undefined ? [] : [`${negated ? "!" : ""}${inside}`];
  });
  // Nx supplies this inclusion implicitly, even when every exclusion
  // lies outside the repository. Dropping an outside inclusion must
  // not turn a mixed list into an all-negative one.
  if (task.outputs.every(isExclusion)) {
    outputs.unshift("**");
  } else if (outputs.every(isExclusion)) {
    return undefined;
  }
  const owner = `${project}:${target}`;
  const literals = outputs.filter(isLiteral);
  const options = {
    ...config?.options,
    ...(configuration ? config?.configurations?.[configuration] : undefined),
    ...task.overrides,
  };
  const artifacts = artifactPaths(metadata, options);
  if (literals.length === outputs.length) {
    const literalMatch = (path: string) =>
      literals.some((output) => output === path || belowOutput(path, output));
    return { owner, outputs, literals, artifacts, matches: (paths) => paths.map(literalMatch) };
  }

  // A directory matched by a glob also includes its descendants. Nx
  // applies exclusions to the entire set, including these descendants.
  const globs = outputs.map((output) => (output === "." ? "**" : output === "!." ? "!**" : output));
  // With !dist/!(pa.node), matching everything together drops pa.node
  // even though Nx stores it. Match the exclusion list as a set of its
  // own so a negated group affects only the files being excluded.
  const separate = globs.some((glob) => isExclusion(glob) && glob.includes("!("));
  const patterns = withDescendants(separate ? globs.filter((glob) => !isExclusion(glob)) : globs);
  const excluded = separate
    ? withDescendants(globs.filter(isExclusion).map((glob) => glob.slice(1)))
    : [];
  return {
    owner,
    outputs,
    literals,
    artifacts,
    matches(paths) {
      try {
        match ??= loadNxNative(context.root).matchGlobPaths;
        const included = match(patterns, paths);
        if (excluded.length === 0) {
          return included;
        }
        const removed = match(excluded, paths);
        return included.map((yes, index) => yes && !removed[index]);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          problem: `could not match the outputs ${outputs.join(", ")} of ${owner} with Nx: ${reason}`,
        };
      }
    },
  };
}

function withDescendants(globs: string[]): string[] {
  return [...globs, ...globs.map((glob) => `${glob}/**`)];
}

// Two globs can cover the same final file before it exists on disk.
// Use the same option precedence as Nx's output interpolation.
function artifactPaths(metadata: TargetCargoMetadata, options: Record<string, unknown>): string[] {
  const directory = metadata.artifactDirectory;
  if (directory === undefined) {
    return [];
  }
  const triples =
    typeof options.targetTriple === "string" ? [options.targetTriple] : (metadata.triples ?? [""]);
  const profile = profileFolder(typeof options.profile === "string" ? options.profile : undefined);
  const files = (metadata.artifactFiles ?? []).flatMap(({ file }) =>
    file.endsWith(".so") ? [file, file.slice(0, -3) + ".dylib"] : [file],
  );
  return triples.flatMap((triple) => files.map((name) => join(directory, triple, profile, name)));
}

/** A literal directory output covers every file below it, including at the repository root. */
export function belowOutput(path: string, directory: string): boolean {
  return directory === "." || path.startsWith(`${directory}/`);
}

function isExclusion(output: string): boolean {
  return output.startsWith("!");
}

// An output relative to the repository, with `/` between its segments and
// without a trailing one, `.` for the repository root itself; `undefined`
// for one outside it. Nx matches the written path below either spelling of
// the root, without following links in the output.
function repositoryPath(output: string, repository: string): string | undefined {
  if (!isAbsolute(output)) {
    const path = normalize(output);
    return leavesFolder(path) ? undefined : path.split(sep).join("/").replace(/\/+$/, "");
  }
  for (const root of [repository, physicalPath(repository)]) {
    const inside = relative(root, output);
    if (!leavesFolder(inside)) {
      return inside.split(sep).join("/") || ".";
    }
  }
  return undefined;
}

// Whether an output names a path rather than a glob: no exclusion and no
// pattern segment, as Nx reads its segments; an escape counts as a pattern.
function isLiteral(output: string): boolean {
  return (
    !isExclusion(output) &&
    output
      .split("/")
      .every(
        (segment) =>
          segment === "" ||
          segment === "." ||
          segment === ".." ||
          literalSegment(segment) === segment,
      )
  );
}
