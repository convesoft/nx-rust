import { basename, isAbsolute, join, normalize, relative } from "node:path";
import type { ExecutorContext, Task } from "@nx/devkit";
import { messageOf } from "../common";
import { loadNxNative, type MatchGlobPaths } from "../compatibility/nx-bridge";
import { literalSegment } from "../graph/nx-glob";
import { leavesFolder, physicalPath, toPosix } from "../graph/real-path";
import { type TargetCargoMetadata, targetCargoMetadataKey } from "../graph/targets";
import { profileFolder } from "./build-records";

export interface BuildOutputs {
  owner: string;
  outputs: string[];
  literals: string[];
  matches(paths: string[]): boolean[] | { problem: string };
  artifacts: string[];
}

const isExclusion = (output: string) => output.startsWith("!");

/** Resolved Nx outputs of a build task (even uncached writers), relative to the repository. */
// @mara implements ADR-STAGED-BUILDS
export function buildOutputs(
  task: Task,
  context: ExecutorContext,
  match?: MatchGlobPaths,
): BuildOutputs | undefined {
  const { project, target, configuration } = task.target;
  const config = context.projectGraph?.nodes[project]?.data.targets?.[target];
  const metadata: TargetCargoMetadata | undefined = config?.metadata?.[targetCargoMetadataKey];
  if (metadata?.target !== "build" || !task.outputs?.length) return undefined;
  const rootPrefix = `${basename(context.root)}/`;
  // A negated group can re-include via an absolute suffix; only strip root prefix without `!(...)`.
  const canStripRoot = !task.outputs.some((o) => isExclusion(o) && o.includes("!("));
  const outputs = task.outputs.flatMap((output) => {
    const negated = isExclusion(output);
    const path = negated ? output.slice(1) : output;
    const inside = repositoryPath(path, context.root, negated);
    if (inside === undefined) return [];
    // Nx lets a relative group such as !debug/!(pa) undo a longer exclusion by suffix.
    if (negated && !isAbsolute(path) && inside.includes("!(")) {
      return [`!**/${inside}`];
    }
    // Nx matches relative exclusions against the tail of the absolute path (`!repo/file` excludes `./file`).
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
  // Nx supplies implicit `**` for all-negative lists, but dropping an out-of-repo inclusion must not trigger it.
  if (task.outputs.every(isExclusion)) outputs.unshift("**");
  else if (outputs.every(isExclusion)) return undefined;
  const owner = `${project}:${target}`;
  const literals = outputs.filter(isLiteral);
  const options = {
    ...config?.options,
    ...(configuration ? config?.configurations?.[configuration] : undefined),
    ...task.overrides,
  };
  const artifacts = artifactPaths(metadata, options);
  if (literals.length === outputs.length) {
    return {
      owner,
      outputs,
      literals,
      artifacts,
      matches: (paths) =>
        paths.map((path) =>
          literals.some((output) => output === path || belowOutput(path, output)),
        ),
    };
  }
  // A glob-matched directory includes its descendants; exclusions apply to the whole set.
  const globs = outputs.map((o) => (o === "." ? "**" : o === "!." ? "!**" : o));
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
        return {
          problem: `could not match the outputs ${outputs.join(", ")} of ${owner} with Nx: ${messageOf(error)}`,
        };
      }
    },
  };
}

// Adding `/**` to `!(...)` inside one glob set changes Nx's semantics; check paths and parents per set.
function matchNegatedGroups(
  match: MatchGlobPaths,
  globs: string[],
  literals: string[],
  paths: string[],
): boolean[] {
  const include = globs.filter((g) => !isExclusion(g)).map((g) => (isLiteral(g) ? `${g}/**` : g));
  const exclude = globs.filter(isExclusion).map((g) => g.slice(1));
  const included = match([...include, ...literals], paths);
  // With exclusions Nx requires an inclusion to match the file itself; otherwise glob-matched folders count too.
  if (exclude.length) {
    const removed = matchPathsAndParents(match, exclude, paths);
    return included.map((yes, i) => yes && !removed[i]);
  }
  const stored = matchPathsAndParents(match, include, paths);
  return included.map((yes, i) => yes || stored[i]);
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
  const hits = new Set(candidates.filter((_, i) => matched[i]));
  return paths.map((path, i) => hits.has(path) || parents[i].some((name) => hits.has(name)));
}

function artifactPaths(metadata: TargetCargoMetadata, options: Record<string, unknown>): string[] {
  const directory = metadata.artifactDirectory;
  if (directory === undefined) return [];
  const triples =
    typeof options.targetTriple === "string" ? [options.targetTriple] : (metadata.triples ?? [""]);
  const profile = profileFolder(typeof options.profile === "string" ? options.profile : undefined);
  const files = (metadata.artifactFiles ?? []).flatMap(({ file }) =>
    file.endsWith(".so") ? [file, `${file.slice(0, -3)}.dylib`] : [file],
  );
  return triples.flatMap((triple) => files.map((name) => join(directory, triple, profile, name)));
}

export const belowOutput = (path: string, directory: string): boolean =>
  directory === "." || path.startsWith(`${directory}/`);

function repositoryPath(output: string, repository: string, negated: boolean): string | undefined {
  if (!isAbsolute(output)) {
    const path = normalize(output);
    return leavesFolder(path) ? undefined : toPosix(path).replace(/\/+$/, "");
  }
  // Nx matches absolute exclusions against the lexical root, while Cargo may reach files via physical path.
  for (const root of negated ? [repository] : [repository, physicalPath(repository)]) {
    const inside = relative(root, output);
    if (!leavesFolder(inside)) return toPosix(inside) || ".";
  }
  return undefined;
}

const isLiteral = (output: string): boolean =>
  !isExclusion(output) &&
  output.split("/").every((s) => s === "" || s === "." || s === ".." || literalSegment(s) === s);
