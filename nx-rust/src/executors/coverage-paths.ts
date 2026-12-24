import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { formatList, messageOf } from "../common";
import { type AffectedReport, gitPrefix } from "./affected";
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
      return query(connection);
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
 */
// @mara implements ADR-AFFECTED-BASELINE-CONTEXT
export function coveragePaths(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): CoveragePaths | { problem: string } {
  const prefix = gitPrefix(workspaceRoot, env);
  if (typeof prefix !== "string") return prefix;
  if (prefix === "") return { gitPrefix: prefix, stored: "" };
  const roots = queryBaseline(workspaceRoot, (connection) =>
    connection
      .prepare(
        `SELECT DISTINCT source_file FROM test_regions WHERE line_start = 1 AND line_end = ${crateRootEnd}`,
      )
      .all()
      .map((row) => String(row.source_file)),
  );
  if ("problem" in roots) {
    return { problem: `the paths of the coverage baseline cannot be read (${roots.problem})` };
  }
  // Not normalized, so that the parent of a linked folder is the one that git sees.
  const top = `${workspaceRoot}/${"../".repeat(prefix.split("/").length - 1)}`;
  const found = new Set<string>();
  for (const root of roots) {
    const inWorkspace = existsSync(`${workspaceRoot}/${root}`);
    const inRepository = existsSync(`${top}${root}`);
    if (inWorkspace && inRepository) continue;
    // Neither exists for a crate that is gone.
    const fromTop = inWorkspace === inRepository ? root.startsWith(prefix) : inRepository;
    found.add(fromTop ? prefix : "");
  }
  const [stored] = found;
  if (found.size > 1) {
    return {
      problem:
        "the coverage baseline holds paths relative to the Cargo workspace and paths relative to the top of the git repository, as after a --diff collection with another build of cargo-affected",
    };
  }
  if (stored === undefined) {
    return {
      problem:
        "the coverage baseline does not show whether its paths are relative to the Cargo workspace or to the top of the git repository",
    };
  }
  return { gitPrefix: prefix, stored };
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
    const base = (prefix: string) =>
      prefix === "" ? "the Cargo workspace" : "the top of the git repository";
    return `cargo-affected names files relative to ${base(other)}, and the baseline relative to ${base(paths.stored)}, as after a change to another build of cargo-affected`;
  }
  return left.length === 0
    ? undefined
    : `git names the changed ${left.length === 1 ? "file" : "files"} ${formatList(left.slice(0, 3))}, which cargo-affected's report does not list`;
}
