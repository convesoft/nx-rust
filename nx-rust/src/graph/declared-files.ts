import type { CreateDependenciesContext } from "@nx/devkit";
import { join, posix, relative, resolve, sep } from "node:path";
import { formatList } from "../common";
import { CargoDiscovery, CargoWorkspace, describeWorkspaces } from "./discovery";
import type { InputDefinition } from "./inputs";
import { literalSegment, nxSegmentMatcher, SegmentMatcher } from "./nx-glob";
import { physicalPath, relativeInside, resolveSegments, toPosix } from "./real-path";
import type { FileInput } from "./settings";
import { discoveredProjectRoots, discoveryReports } from "./workspace-index";

export interface DeclaredFiles {
  filesets: InputDefinition[];
  problems: string[];
  patterns: DeclaredPattern[];
}

export interface DeclaredPattern {
  input: FileInput;
  alternative: string;
  crate: string;
  manifestFolder: string;
  folder: string;
  glob: string;
  namesFolders: boolean;
  unread: boolean;
  crateFilesets: readonly string[];
}

export interface DeclaredScope {
  crate: string;
  projectRoots: readonly string[];
  cargoDirectories?: readonly string[];
  matches?: SegmentMatcher;
}

const globCharacters = /[*?[\]{}()\\]/;
const parentAfterGlob = /(^|[/{,])\.\.($|[/},])/;
const maximumAlternatives = 256;
const escapeGlob = (path: string) => path.replace(/[*?[\]{}()\\]/g, (c) => `\\${c}`);
const isBelow = (folder: string, path: string) => path.startsWith(`${folder}/`);
const lastSegment = (path: string) =>
  path
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .pop() ?? "";

// Resolves `fileInputs` into `{workspaceRoot}/...` filesets with `includeIgnored`.
// Expands braces, tracks traversed symlinks, appends `/**` for folder-naming globs,
// duplicates nested project roots below the walk root (Nx scopes `includeIgnored` to
// the deepest containing project), and excludes Cargo build/artifact directories.
// @mara implements REQ-BUILD-SCRIPT-INPUTS
// @mara implements REQ-FILE-INPUTS-HASHABLE
export function declaredFiles(
  fileInputs: readonly FileInput[],
  workspace: Pick<CargoWorkspace, "root" | "report">,
  repositoryRoot: string,
  scope: DeclaredScope,
): DeclaredFiles {
  const filesets = new Map<string, InputDefinition>();
  const problems: string[] = [];
  const patterns: DeclaredPattern[] = [];
  const crateFilesets: string[] = [];
  const realRoot = physicalPath(repositoryRoot);
  const directories = cargoDirectories(workspace);
  const declare = (path: string) => {
    const fileset = path === "" ? "{workspaceRoot}/**/*" : `{workspaceRoot}/${path}`;
    filesets.set(fileset, { fileset, includeIgnored: true });
  };
  const matches = scope.matches ?? nxSegmentMatcher(repositoryRoot);
  for (const input of fileInputs) {
    if (parentAfterGlob.test(splitPattern(input, repositoryRoot).glob)) {
      problems.push(
        `${input.manifest}: the fileInputs pattern ${JSON.stringify(input.pattern)} has a ".." segment after a glob character, so that nx-rust cannot tell which folder it reaches, and Nx cannot hash it. Put every ".." before the first glob character, such as "*", "?" or "{".`,
      );
      continue;
    }
    const alternatives = braceAlternatives(input.pattern);
    for (const alternative of alternatives ?? [input.pattern]) {
      const shown = { ...input, alternative };
      const { start, fixed, glob } = splitPattern(
        { ...input, pattern: alternative },
        repositoryRoot,
      );
      const { real, links } = resolveSegments(start, fixed);
      const path = relativeInside(realRoot, real);
      if (path === undefined) {
        const resolved = [real, glob].filter((part) => part !== "").join("/");
        problems.push(outsideProblem(shown, `resolves to ${resolved}`));
        continue;
      }
      const outsideLink = links.find((link) => relativeInside(realRoot, link) === undefined);
      if (outsideLink !== undefined) {
        problems.push(outsideProblem(shown, `runs through the symbolic link ${outsideLink}`));
        continue;
      }
      const directory = directories.find((dir) => relativeInside(dir.realPath, real) !== undefined);
      if (directory !== undefined) {
        const shownDir = relativeInside(repositoryRoot, directory.path) || directory.path;
        problems.push(
          `${shown.manifest}: the fileInputs pattern ${quoted(shown)} resolves into ${shownDir}, Cargo's ${directory.role} of ${describeWorkspaces([workspace.root])}. Cargo writes the files there; declare the files that they are made from instead.`,
        );
        continue;
      }
      const folders = namesFolders(alternative);
      const declareNaming = (base: string, rest: string) => {
        const named = [base, rest].filter((part) => part !== "").join("/");
        declare(named);
        const hasGlob = rest.split("/").some((segment) => literalSegment(segment) === undefined);
        if (folders && rest !== "" && hasGlob && lastSegment(rest) !== "**") {
          declare(`${named}/**`);
        }
      };
      links.forEach((link) => declare(escapeGlob(relativeInside(realRoot, link) ?? "")));
      declareNaming(escapeGlob(path), glob);
      const { folder, rest } = walkRoot(toPosix(path), glob);
      const unread = alternatives === undefined;
      for (const root of folder === "" ? [] : scope.projectRoots) {
        if (isBelow(folder, root)) {
          const names = root.slice(folder.length + 1).split("/");
          const below = unread ? ["**"] : patternsBelow(rest, names, { folders, matches });
          below.forEach((pattern) => declareNaming(escapeGlob(root), pattern));
        }
      }
      const manifestFolder = physicalPath(join(repositoryRoot, posix.dirname(input.manifest)));
      patterns.push({
        input,
        alternative,
        crate: scope.crate,
        manifestFolder: toPosix(relative(realRoot, manifestFolder)),
        folder,
        glob: rest,
        namesFolders: folders,
        unread,
        crateFilesets,
      });
    }
  }
  // Keep Cargo's build/artifact directories out of `includeIgnored` keys (ADR-RESULTS-ONLY-CACHE)
  // unless a pattern explicitly points into that directory.
  const outputs =
    scope.cargoDirectories ??
    directories.flatMap(({ realPath }) => relativeInside(realRoot, realPath) ?? []).map(toPosix);
  for (const directory of [...new Set(outputs)].sort()) {
    const held = patterns.some(({ folder }) => folder === "" || isBelow(folder, directory));
    const declared = patterns.some(
      ({ folder }) => folder === directory || isBelow(directory, folder),
    );
    if (directory !== "" && held && !declared) {
      const fileset = `!{workspaceRoot}/${escapeGlob(directory)}`;
      filesets.set(fileset, { fileset, includeIgnored: true });
    }
  }
  crateFilesets.push(...filesets.keys());
  return { filesets: [...filesets.values()], problems, patterns };
}

export function knownCargoDirectories(
  discovery: Pick<CargoDiscovery, "workspaceRoot" | "workspaces" | "pathDependencyReports">,
): string[] {
  const realRoot = physicalPath(discovery.workspaceRoot);
  const directories = new Set<string>();
  for (const report of discoveryReports(discovery)) {
    for (const directory of [report.target_directory, report.build_directory]) {
      const inside =
        directory === undefined ? undefined : relativeInside(realRoot, physicalPath(directory));
      if (inside) {
        directories.add(toPosix(inside));
      }
    }
  }
  return [...directories].sort();
}

export function namesFolders(pattern: string): boolean {
  return /\/\.?$/.test(pattern) || literalSegment(lastSegment(pattern)) !== undefined;
}

function walkRoot(path: string, glob: string): { folder: string; rest: string } {
  const folder = path === "" ? [] : [path];
  const segments = glob.split("/").filter(Boolean);
  let index = 0;
  for (; index < segments.length; index++) {
    const name = literalSegment(segments[index]);
    if (name === undefined) {
      break;
    }
    folder.push(name);
  }
  return { folder: folder.join("/"), rest: segments.slice(index).join("/") };
}

export function pluginProjectRoots(
  discovery: Pick<CargoDiscovery, "workspaceRoot" | "workspaces">,
): string[] {
  return discoveredProjectRoots(discovery).filter((root) => root !== ".");
}

export function failOnUncoveredProjectFolders(
  patterns: readonly DeclaredPattern[],
  projects: CreateDependenciesContext["projects"],
  matches: SegmentMatcher,
): void {
  const names = new Map<string, string>();
  for (const [name, project] of Object.entries(projects)) {
    const root = toPosix(posix.normalize(project.root ?? "")).replace(/\/$/, "");
    if (root !== "" && root !== "." && !names.has(root)) {
      names.set(root, name);
    }
  }
  const roots = [...names.keys()].sort();
  const problems = new Map<string, Set<string>>();
  for (const pattern of patterns) {
    const owner = pattern.folder === "" ? undefined : deepestHolder(roots, pattern.folder);
    if (owner === undefined) {
      continue;
    }
    for (const root of roots) {
      if (!isBelow(pattern.folder, root)) {
        continue;
      }
      const prefix = `{workspaceRoot}/${escapeGlob(root)}`;
      const covered = (glob: string) =>
        pattern.crateFilesets.includes(prefix) ||
        [glob, "**", "**/*"].some((whole) => pattern.crateFilesets.includes(`${prefix}/${whole}`));
      const between = root.slice(pattern.folder.length + 1).split("/");
      const below = (
        pattern.unread
          ? ["**"]
          : patternsBelow(pattern.glob, between, { folders: pattern.namesFolders, matches })
      ).filter((glob) => !covered(glob));
      if (below.length === 0) {
        continue;
      }
      const lines = below.map(
        (glob) => `${escapeGlob(posix.relative(pattern.manifestFolder, root) || ".")}/${glob}`,
      );
      const message = [
        `${pattern.input.manifest}: the fileInputs pattern ${quoted({ ...pattern.input, alternative: pattern.alternative })} of {crates} names files in ${root}, the folder of the project "${names.get(root)}", which Nx would leave out of the cache keys.`,
        `The pattern starts in ${pattern.folder}, inside the folder of the project "${names.get(owner)}", and Nx matches such a pattern only against that project's own files, not against those of a project in a folder below it.`,
        `nx-rust adds a pattern for the folder of each project that it creates, but "${names.get(root)}" comes from another plugin or entry.`,
        `Add ${formatList(lines.map((line) => JSON.stringify(line)))} beside it in the fileInputs of ${pattern.input.manifest}, or narrow the pattern so that it does not reach ${root}.`,
      ].join(" ");
      problems.set(message, (problems.get(message) ?? new Set<string>()).add(pattern.crate));
    }
  }
  if (problems.size > 0) {
    throw new Error(
      [...problems]
        .map(([message, crates]) => {
          const sorted = [...crates].sort();
          return message.replace(
            "{crates}",
            `${sorted.length === 1 ? "the crate" : "the crates"} ${formatList(sorted)}`,
          );
        })
        .join("\n"),
    );
  }
}

// NFA simulation over `glob` segments to compute residual patterns below a nested folder.
export function patternsBelow(
  glob: string,
  names: readonly string[],
  options: { folders: boolean; matches: SegmentMatcher },
): string[] {
  const segments = glob.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) {
    return ["**"];
  }
  // Epsilon-closure: each `**` can match zero segments.
  const close = (states: Set<number>): Set<number> => {
    for (const state of states) {
      for (let next = state; segments[next] === "**"; next++) {
        states.add(next + 1);
      }
    }
    return states;
  };
  let states = close(new Set([0]));
  for (const name of names) {
    const next = new Set<number>();
    for (const state of states) {
      if (state < segments.length) {
        if (segments[state] === "**") {
          next.add(state);
        } else if (options.matches(segments[state], name)) {
          next.add(state + 1);
        }
      }
    }
    states = close(next);
    // Pattern matched a folder holding the target folder, so everything below matches.
    if (options.folders && states.has(segments.length)) {
      return ["**"];
    }
  }
  // A file-only pattern does not match the folder itself.
  const found = new Set(
    [...states]
      .filter((state) => state < segments.length)
      .map((state) => segments.slice(state).join("/")),
  );
  if (found.has("**") || found.has("**/*")) {
    return ["**"];
  }
  return [...found].filter((pattern) => !found.has(`**/${pattern}`)).sort();
}

function braceAlternatives(pattern: string): string[] | undefined {
  let open = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") {
      i++;
    } else if (pattern[i] === "{") {
      open = i;
      break;
    }
  }
  if (open === -1) {
    return [pattern];
  }
  const commas: number[] = [];
  let depth = 0;
  let close = -1;
  for (let i = open + 1; i < pattern.length && close === -1; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      if (depth === 0) {
        close = i;
      } else {
        depth--;
      }
    } else if (c === "," && depth === 0) {
      commas.push(i);
    }
  }
  if (close === -1) {
    return [pattern];
  }
  const bounds = [open, ...commas, close];
  const results: string[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const alt = pattern.slice(bounds[i] + 1, bounds[i + 1]);
    const expanded = braceAlternatives(
      `${pattern.slice(0, open)}${alt}${pattern.slice(close + 1)}`,
    );
    if (expanded === undefined || results.length + expanded.length > maximumAlternatives) {
      return undefined;
    }
    results.push(...expanded);
  }
  return results;
}

function deepestHolder(roots: readonly string[], folder: string): string | undefined {
  let holder: string | undefined;
  for (const root of roots) {
    if ((folder === root || isBelow(root, folder)) && root.length > (holder?.length ?? -1)) {
      holder = root;
    }
  }
  return holder;
}

// Absolute patterns inside `repositoryRoot` start at its physical path so links in the
// root spelling (e.g. `/tmp` on macOS) are not recorded as links traversed by the pattern.
function splitPattern(
  input: FileInput,
  repositoryRoot: string,
): { start: string; fixed: string[]; glob: string } {
  let pattern = input.pattern;
  let start = physicalPath(join(repositoryRoot, posix.dirname(input.manifest)));
  if (posix.isAbsolute(pattern)) {
    const root = repositoryRoot.endsWith(sep) ? repositoryRoot : `${repositoryRoot}${sep}`;
    const underRoot = pattern.startsWith(root);
    start = underRoot ? physicalPath(repositoryRoot) : sep;
    pattern = underRoot ? pattern.slice(root.length) : pattern;
  }
  const fixed: string[] = [];
  const glob: string[] = [];
  for (const segment of pattern.split("/")) {
    if (segment !== "" && segment !== ".") {
      (glob.length > 0 || globCharacters.test(segment) ? glob : fixed).push(segment);
    }
  }
  return { start, fixed, glob: glob.join("/") };
}

interface CargoDirectory {
  role: string;
  path: string;
  realPath: string;
}

function cargoDirectories(workspace: Pick<CargoWorkspace, "report">): CargoDirectory[] {
  const { build_directory: build, target_directory: artifact } = workspace.report;
  const dir = (role: string, path: string): CargoDirectory => ({
    role,
    path: resolve(path),
    realPath: physicalPath(path),
  });
  return build === undefined || physicalPath(build) === physicalPath(artifact)
    ? [dir(build === undefined ? "artifact directory" : "build and artifact directory", artifact)]
    : [dir("build directory", build), dir("artifact directory", artifact)];
}

type ShownPattern = FileInput & { alternative?: string };

function quoted({ pattern, alternative }: ShownPattern): string {
  return alternative === undefined || alternative === pattern
    ? JSON.stringify(pattern)
    : `${JSON.stringify(pattern)} (its alternative ${JSON.stringify(alternative)})`;
}

function outsideProblem(input: ShownPattern, where: string): string {
  return `${input.manifest}: the fileInputs pattern ${quoted(input)} ${where}, outside the repository, whose files Nx does not track. To key the crate's tasks on such files, add a command to runtimeInputs that prints them or a hash of them; nx affected does not see a change to its output.`;
}
