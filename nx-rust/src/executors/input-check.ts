import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { configuredDepInfoBasedir } from "../cargo/dep-info-basedir";
import { compareText } from "../common";
import type { BuildRecordSource } from "../graph/build-records";
import { relativeInside, toPosix } from "../graph/real-path";
import { type BuildSelection, nameRecords, type NamedRecord, parseRecord } from "./build-records";
import type { NxTaskFiles } from "./nx-task-files";

export interface BuildInputCheck {
  task: string;
  crate: string;
  manifest: string;
  records: BuildRecordSource;
  directories: { artifact: string; build: string };
  /** Overrides `directories.artifact` when records stay in a stage (e.g. `napi-build`/`wasm-build`). */
  recordsFolder?: string;
  selection: BuildSelection;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

interface ReadFile {
  file: string;
  link?: string;
  folder?: string;
}

/** Verify every repository file Cargo's dep-info records read is covered by Nx's task inputs. */
// @mara implements REQ-BUILD-INPUT-CHECK
export async function checkBuildInputs(
  check: BuildInputCheck,
  repositoryRoot: string,
  nx: () => Promise<NxTaskFiles>,
): Promise<string | undefined> {
  const root = realPathOf(repositoryRoot) ?? resolve(repositoryRoot);
  const artifactDirectory = check.directories.artifact;
  const cargoDirectories = [artifactDirectory, check.directories.build];
  const records = nameRecords(
    check.records,
    check.crate,
    check.selection,
    check.env,
    check.recordsFolder ?? artifactDirectory,
    check.cwd,
  );
  const found = new Map<string, ReadFile>();
  const folders: string[] = [];
  let configuredBasedir: string | undefined | null = null;
  const getBasedir = () =>
    configuredBasedir === null
      ? (configuredBasedir = configuredDepInfoBasedir(check.cwd, check.env))
      : configuredBasedir;
  for (const record of records) {
    for (const { path, basedir } of recordedPaths(record, getBasedir)) {
      const spelled = isAbsolute(path)
        ? path
        : basedir === undefined
          ? undefined
          : join(basedir, path);
      const resolved =
        spelled === undefined ? undefined : resolveRepoPath(spelled, root, cargoDirectories);
      if (resolved === undefined) continue;
      if (resolved.isFolder) {
        folders.push(resolved.file);
      } else if (!found.has(resolved.file)) {
        found.set(resolved.file, { file: resolved.file, link: resolved.link });
      }
    }
  }
  if (found.size === 0 && folders.length === 0) return undefined;
  const files = await nx();
  for (const folder of new Set(folders)) {
    for (const file of files.filesBelow(folder)) {
      const resolved = resolveRepoPath(join(repositoryRoot, file), root, cargoDirectories, file);
      if (resolved !== undefined && !found.has(resolved.file)) {
        found.set(resolved.file, { file: resolved.file, link: resolved.link, folder });
      }
    }
  }
  const uncovered = [...found.values()]
    .filter(({ file }) => !files.inputFiles.has(file))
    .sort((a, b) => compareText(a.file, b.file));
  return uncovered.length === 0 ? undefined : failureMessage(check, uncovered, root);
}

/**
 * Resolve each dep-info path's base dir: Cargo writes paths relative to `build.dep-info-basedir`
 * when inside it, so a relative target path beside the `.d` file reveals that basedir directly;
 * otherwise fall back to Cargo's configured `dep-info-basedir`.
 */
function recordedPaths(
  record: NamedRecord,
  configured: () => string | undefined,
): { path: string; basedir: string | undefined }[] {
  let text: string;
  try {
    text = readFileSync(record.path, "utf8");
  } catch {
    return [];
  }
  return parseRecord(text).flatMap(({ target, paths }) => {
    const basedir = paths.some((path) => !isAbsolute(path))
      ? ((isAbsolute(target) ? configured() : basedirFromArtifact(dirname(record.path), target)) ??
        configured())
      : undefined;
    return paths.map((path) => ({ path, basedir }));
  });
}

function basedirFromArtifact(folder: string, artifact: string): string | undefined {
  const relativePath = normalize(artifact);
  const full = join(folder, basename(relativePath));
  const suffix = `${sep}${relativePath}`;
  return full.endsWith(suffix) ? full.slice(0, full.length - suffix.length) || sep : undefined;
}

/**
 * Resolve a recorded or Nx-listed path to its canonical repo-relative path (following symlinks
 * and macOS on-disk case), excluding missing paths, paths outside the repo, and Cargo directories.
 */
function resolveRepoPath(
  path: string,
  root: string,
  cargoDirectories: readonly string[],
  listed?: string,
): { file: string; link?: string; isFolder: boolean } | undefined {
  const real = realPathOf(path);
  const rel = real === undefined ? undefined : relativeInside(root, real);
  if (
    real === undefined ||
    rel === undefined ||
    cargoDirectories.some((directory) => relativeInside(directory, real) !== undefined)
  ) {
    return undefined;
  }
  const file = toPosix(rel);
  let stats: Stats;
  try {
    stats = statSync(real);
  } catch {
    return undefined;
  }
  if (listed !== undefined) {
    return stats.isFile()
      ? { file, link: file === listed ? undefined : listed, isFolder: false }
      : undefined;
  }
  const isFolder = stats.isDirectory();
  // Preserve the symlink path through which Cargo recorded the file when it lies in the repo.
  const lexicalRel = relativeInside(root, resolve(path));
  const lexical = lexicalRel === undefined ? undefined : toPosix(lexicalRel);
  const link =
    !isFolder && lexical !== undefined && lexical !== file && isLink(join(root, lexical))
      ? lexical
      : undefined;
  return { file, link, isFolder };
}

// @mara implements REQ-DIAGNOSTICS
function failureMessage(
  check: BuildInputCheck,
  uncovered: readonly ReadFile[],
  root: string,
): string {
  const crateFolder =
    realPathOf(join(root, dirname(check.manifest))) ?? join(root, dirname(check.manifest));
  const fromCrate = (file: string) => toPosix(relative(crateFolder, join(root, file))) || ".";
  const lines = uncovered.map(({ file, link, folder }) => {
    const notes = [
      link === undefined ? "" : `through the symbolic link ${link}`,
      folder === undefined
        ? ""
        : `in the folder ${folder === "" ? "at the repository root" : folder}, which cargo records as a whole`,
    ].filter(Boolean);
    return `- ${file}${notes.length === 0 ? "" : `, ${notes.join(", ")}`}`;
  });
  const patterns = [...new Set(uncovered.map(({ file }) => escapeGlob(fromCrate(file))))];
  const folders = [
    ...new Set(uncovered.flatMap(({ folder }) => (folder === undefined ? [] : [folder]))),
  ];
  return [
    `${check.task}: cargo build read files in the repository that none of the task's inputs covers, so Nx would store its result under a cache key that misses them. The task fails, so that Nx stores no result for it.`,
    `The crate ${check.crate} read:`,
    ...lines,
    `Declare them under fileInputs in the [package.metadata.nx] table of ${check.manifest}, beside the patterns that it lists already:`,
    `fileInputs = [${patterns.map((pattern) => JSON.stringify(pattern)).join(", ")}]`,
    ...folders.map((folder) => {
      const escaped = escapeGlob(fromCrate(folder));
      return `A pattern for the folder ${folder === "" ? "at the repository root" : folder}, ${JSON.stringify(escaped === "." ? "**" : `${escaped}/**`)}, also covers the files that are added to it later.`;
    }),
  ].join("\n");
}

const escapeGlob = (path: string): string => path.replace(/[*?[\]{}()\\]/g, (c) => `\\${c}`);

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function realPathOf(path: string): string | undefined {
  try {
    const real = realpathSync.native(path);
    return process.platform === "darwin" ? caseOnDisk(real) : real;
  } catch {
    return undefined;
  }
}

/** Match on-disk filename case for case-insensitive filesystems (macOS). */
function caseOnDisk(path: string): string {
  let current: string = sep;
  for (const name of path.split(sep).filter(Boolean)) {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return path;
    }
    const stored = entries.includes(name)
      ? name
      : (entries.find((entry) => entry.toLowerCase() === name.toLowerCase()) ?? name);
    current = join(current, stored);
  }
  return current;
}
