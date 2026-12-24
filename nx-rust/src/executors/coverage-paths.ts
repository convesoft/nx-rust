import { existsSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { type CargoPackage, metadataArguments, runMetadataSync } from "../cargo/metadata";
import { formatList, messageOf } from "../common";
import { realPath } from "../graph/real-path";
import { type AffectedReport, gitHolds, gitPrefix } from "./affected";
import { baselineDatabase } from "./test-mode";

// cargo-affected files each test under the crate root of its binary, with a range that ends here.
// Kept in SQL, because the value is no safe integer in JavaScript.
export const crateRootEnd = "9223372036854775807";

/** Reads the baseline without creating files beside it. */
export function queryBaseline<T>(
  workspaceRoot: string,
  query: (connection: DatabaseSync) => T,
): T | { problem: string } {
  try {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const database = join(workspaceRoot, baselineDatabase);
    // Immutable mode ignores a -wal file, whose rows may be newer.
    if (existsSync(`${database}-wal`)) {
      return { problem: `${baselineDatabase} has a -wal file beside it` };
    }
    const location = pathToFileURL(database);
    location.searchParams.set("immutable", "1");
    const connection = new DatabaseSync(location, { readOnly: true });
    try {
      const result = query(connection);
      return existsSync(`${database}-wal`)
        ? { problem: `${baselineDatabase} changed while it was read` }
        : result;
    } finally {
      connection.close();
    }
  } catch (error) {
    return { problem: messageOf(error) };
  }
}

/** The folder that the baseline's paths start from. */
export interface CoveragePaths {
  /** The Cargo workspace relative to the top of its git repository, as `rust/`; empty at the top. */
  gitPrefix: string;
  /** What the baseline puts before a path of the workspace: `gitPrefix`, or nothing. */
  stored: string;
}

/**
 * cargo-affected 0.4.1 files sources relative to the Cargo workspace, and builds with
 * max-sixty/cargo-affected#170 relative to the top of the git repository. Both report version
 * 0.4.1 and neither discards the other's rows, so the baseline's own rows have to tell.
 *
 * @param targets the crate roots of the members' targets, relative to the Cargo workspace
 */
// @mara implements ADR-AFFECTED-BASELINE-CONTEXT
export function coveragePaths(
  workspaceRoot: string,
  targets: readonly string[],
  env: NodeJS.ProcessEnv,
): CoveragePaths | { problem: string } {
  const prefix = gitPrefix(workspaceRoot, env);
  if (typeof prefix !== "string") return prefix;
  if (prefix === "") return { gitPrefix: prefix, stored: "" };
  const rows = queryBaseline(workspaceRoot, (connection) =>
    connection
      .prepare(
        `SELECT DISTINCT source_file, collect_sha FROM test_regions WHERE line_start = 1 AND line_end = ${crateRootEnd}`,
      )
      .all()
      .map((row) => ({
        root: posix.normalize(String(row.source_file)),
        commit: String(row.collect_sha),
      })),
  );
  if ("problem" in rows) {
    return { problem: `the paths of the coverage baseline cannot be read (${rows.problem})` };
  }
  const inWorkspace = new Set(targets.map((target) => posix.normalize(target)));
  const inRepository = new Set(targets.map((target) => posix.join(prefix, target)));
  const known = rows.filter(({ root }) => inWorkspace.has(root) || inRepository.has(root));
  const gone = rows.filter((row) => !known.includes(row));
  // The collection ran on a clean commit, which still holds a crate root that is gone by now.
  const held = gitHolds(
    workspaceRoot,
    gone.flatMap(({ root, commit }) => [
      `${commit}:${posix.join(prefix, root)}`,
      `${commit}:${root}`,
    ]),
    env,
  );
  if ("problem" in held) return held;
  const places = [
    ...known.map(({ root }) => ({
      root,
      workspace: inWorkspace.has(root),
      repository: inRepository.has(root),
    })),
    ...gone.map(({ root }, index) => ({
      root,
      workspace: held.present[2 * index],
      repository: held.present[2 * index + 1],
    })),
  ];
  const unclear = places.find((place) => place.workspace === place.repository);
  if (unclear !== undefined || places.length === 0) {
    return {
      problem: `the coverage baseline does not show whether its paths are relative to the Cargo workspace or to the top of the git repository${unclear === undefined ? "" : `, as for ${unclear.root}`}`,
    };
  }
  const stored = places[0].repository ? prefix : "";
  return places.every((place) => place.repository === places[0].repository)
    ? { gitPrefix: prefix, stored }
    : {
        problem:
          "the coverage baseline holds paths relative to the Cargo workspace and paths relative to the top of the git repository, as after a --diff collection with another build of cargo-affected",
      };
}

const base = (prefix: string) =>
  prefix === "" ? "the Cargo workspace" : "the top of the git repository";

const otherBase = (reported: string, stored: string) =>
  `cargo-affected names files relative to ${base(reported)}, and the baseline relative to ${base(stored)}, as after a change to another build of cargo-affected`;

/**
 * Why `--diff` could file its rows from another folder than the rows that it keeps. A report leaves
 * out files without changed lines, such as binary ones, so only the files that it names count.
 *
 * @param changed relative to the top of the git repository
 */
export function diffPathsProblem(
  report: AffectedReport,
  changed: readonly string[],
  paths: CoveragePaths,
): string | undefined {
  if (paths.gitPrefix === "") return undefined;
  const inRepository = new Set(changed);
  const inWorkspace = new Set(
    changed
      .filter((path) => path.startsWith(paths.gitPrefix))
      .map((path) => path.slice(paths.gitPrefix.length)),
  );
  const named = report.changedFiles
    .map((file) => file.path)
    .filter((path) => !path.endsWith(".profraw"));
  const fits = [
    ...(named.every((path) => inWorkspace.has(path)) ? [""] : []),
    ...(named.every((path) => inRepository.has(path)) ? [paths.gitPrefix] : []),
  ];
  if (fits.length === 1) {
    return fits[0] === paths.stored ? undefined : otherBase(fits[0], paths.stored);
  }
  if (fits.length === 0) return "cargo-affected's report names files that git does not list";
  // Without a test to collect, --diff adds no rows.
  return report.selected.length === 0
    ? undefined
    : "the changed files do not show whether this cargo-affected names files as the baseline does";
}

/**
 * Why the report cannot be read with the baseline's paths: it leaves out a changed file of the
 * workspace, or it names the files from another folder than the baseline does.
 *
 * @param changed relative to the repository root, as `gitChangedFiles` gives them
 */
// @mara implements REQ-SELECTION-SAFETY
export function reportedPathsProblem(
  report: AffectedReport,
  changed: readonly string[],
  workspaceFolder: string,
  paths: CoveragePaths,
): string | undefined {
  const folder = workspaceFolder === "" ? "" : `${workspaceFolder}/`;
  const files = changed
    .filter((path) => path.startsWith(folder) && !path.startsWith("../"))
    .filter((path) => !path.endsWith(".profraw"));
  const listed = new Set(report.changedFiles.map((file) => file.path));
  const missing = (prefix: string) =>
    files.filter((path) => !listed.has(prefix + path.slice(folder.length)));
  const left = missing(paths.stored);
  const other = paths.stored === "" ? paths.gitPrefix : "";
  // A report relative to the workspace never lists every file under `gitPrefix` too, but one
  // relative to the repository can list files of the same names outside the workspace.
  if (
    files.length > 0 &&
    other !== paths.stored &&
    (left.length > 0 || paths.stored === "") &&
    missing(other).length === 0
  ) {
    return otherBase(other, paths.stored);
  }
  return left.length === 0
    ? undefined
    : `git names the changed ${left.length === 1 ? "file" : "files"} ${formatList(left.slice(0, 3))}, which cargo-affected's report does not list`;
}

/** The crate roots of the packages' targets, relative to the Cargo workspace. */
export function targetRoots(
  packages: readonly { targets: readonly { src_path?: string }[] }[],
  workspaceRoot: string,
): string[] {
  // cargo prints the workspace root resolved when it starts from its working directory.
  const root = realPath(workspaceRoot);
  return packages.flatMap((pkg) =>
    pkg.targets.flatMap((target) =>
      target.src_path === undefined ? [] : [relative(root, target.src_path).split(sep).join("/")],
    ),
  );
}

export function workspaceTargetRoots(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): { targets: string[]; packages: CargoPackage[] } | { problem: string } {
  try {
    const { report } = runMetadataSync(
      // With --manifest-path, cargo keeps the symbolic links of that path in the ones it prints.
      metadataArguments(join(realPath(workspaceRoot), "Cargo.toml")),
      workspaceRoot,
      env,
      (message) => new Error(message),
    );
    return report.workspace_root === undefined || report.packages === undefined
      ? { problem: "cargo metadata printed no workspace_root or packages" }
      : {
          targets: targetRoots(report.packages, report.workspace_root),
          packages: report.packages,
        };
  } catch (error) {
    return { problem: messageOf(error) };
  }
}
