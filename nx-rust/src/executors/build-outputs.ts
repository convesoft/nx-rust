import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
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
  const rootPrefix = `${basename(context.root)}/`;
  // A negated group can put a file back by matching just a suffix of
  // its absolute path. In that case keep the original exclusions only.
  const canStripRoot = !task.outputs.some((output) => isExclusion(output) && output.includes("!("));
  const outputs = task.outputs.flatMap((output) => {
    const negated = isExclusion(output);
    const path = negated ? output.slice(1) : output;
    const inside = repositoryPath(path, context.root, negated);
    if (inside === undefined) {
      return [];
    }
    // Nx can match a relative exclusion against the end of the absolute
    // path. In a workspace named repo, !repo/file also excludes ./file.
    if (
      canStripRoot &&
      negated &&
      inside === path &&
      path.startsWith(rootPrefix) &&
      isLiteral(path)
    ) {
      return [output, `!${path.slice(rootPrefix.length)}`];
    }
    return [`${negated ? "!" : ""}${inside}`];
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
  const negatedGroup = globs.some((glob) => glob.includes("!("));
  const patterns = negatedGroup ? globs : [...globs, ...globs.map((glob) => `${glob}/**`)];
  return {
    owner,
    outputs,
    literals,
    artifacts,
    matches(paths) {
      try {
        match ??= loadNxNative(context.root).matchGlobPaths;
        return negatedGroup
          ? matchNegatedGroups(match, patterns, literals, paths)
          : match(patterns, paths);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          problem: `could not match the outputs ${outputs.join(", ")} of ${owner} with Nx: ${reason}`,
        };
      }
    },
  };
}

// Nx matches dist/debug/pa against dist/!(debug), but adding dist/!(debug)/**
// to the same set removes it. Check the original patterns against each path
// and its parents instead. Keep negation within its own inclusion or exclusion set.
function matchNegatedGroups(
  match: MatchGlobPaths,
  globs: string[],
  literals: string[],
  paths: string[],
): boolean[] {
  const include = globs.filter((glob) => !isExclusion(glob));
  const exclude = globs.filter(isExclusion).map((glob) => glob.slice(1));
  const patterns = include.map((glob) => (isLiteral(glob) ? `${glob}/**` : glob));
  const included = match([...patterns, ...literals], paths);
  // With exclusions Nx requires an inclusion to match the file itself.
  // Otherwise it also stores the contents of folders matched by a glob.
  if (exclude.length) {
    const removed = matchPathsAndParents(match, exclude, paths);
    return included.map((yes, index) => yes && !removed[index]);
  }
  const stored = matchPathsAndParents(match, patterns, paths);
  return included.map((yes, index) => yes || stored[index]);
}

function matchPathsAndParents(
  match: MatchGlobPaths,
  patterns: string[],
  paths: string[],
): boolean[] {
  const parents = paths.map((path) => {
    const names: string[] = [];
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      names.push(path.slice(0, end));
    }
    return names;
  });
  const candidates = [...new Set([...paths, ...parents.flat()])];
  const matched = match(patterns, candidates);
  const hits = new Set(candidates.filter((_, index) => matched[index]));
  return paths.map((path, i) => hits.has(path) || parents[i].some((name) => hits.has(name)));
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
// for one outside it.
function repositoryPath(output: string, repository: string, negated: boolean): string | undefined {
  if (!isAbsolute(output)) {
    const path = normalize(output);
    return leavesFolder(path) ? undefined : path.split(sep).join("/").replace(/\/+$/, "");
  }
  // Nx applies absolute exclusions to the workspace root as written.
  // A Cargo writer can still reach the file through either spelling.
  const roots = negated ? [repository] : [repository, physicalPath(repository)];
  for (const root of roots) {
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
