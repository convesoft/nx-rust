import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { errorCode, formatList, isRecord, pushMap } from "../common";
import {
  filtersetEscape,
  maxSelectionBytes,
  parseStatusReport,
  type SelectedTest,
  type StatusExit,
} from "./affected";
import {
  type BaselineContext,
  contextDifferences,
  contextRecordFile,
  isContextVariable,
  readContextRecord,
  writeContextRecord,
} from "./baseline-context";
import {
  type CargoTargetOptions,
  compilingFlags,
  maxFiltersetBytes,
  workspaceUnificationFlags,
} from "./command";
import { queryBaseline } from "./coverage-paths";

export const databaseFiles: readonly string[] = [
  "coverage.db",
  "coverage.db-wal",
  "coverage.db-shm",
].map((file) => join("target", "affected", file));

export const collectionLockFile = join("target", "affected", "nx-rust-collect.lock");

export interface CollectionFlags {
  locked: boolean;
  workspaceUnification: boolean;
}

// No `--no-tests` (cargo-affected passes its own) and no `--target` (excluded from baseline flags).
export function collectionNextestArguments(
  options: CargoTargetOptions,
  flags: CollectionFlags,
): string[] {
  return [
    "--workspace",
    "--no-fail-fast",
    ...compilingFlags({ ...options, targetTriple: undefined }, "--cargo-profile"),
    ...(flags.workspaceUnification ? [...workspaceUnificationFlags] : []),
    ...(flags.locked ? ["--locked"] : []),
  ];
}

export function collectArguments(diff: boolean, nextestArgs: readonly string[]): string[] {
  return ["affected", "collect", ...(diff ? ["--diff"] : []), "--", ...nextestArgs];
}

/**
 * Filtersets that hold a `--diff` collection to its planned tests under a named nextest profile.
 * cargo-affected puts its selection into `default-filter` of the profile `default`, which a
 * `default-filter` of the named profile replaces, so nextest would run every test.
 *
 * They name no binary: nextest skips a binary that a filterset rules out, and cargo-affected then
 * deletes the stored coverage of its tests. A test of the same name elsewhere runs as well.
 */
// @mara implements REQ-BASELINE
export function plannedTestFiltersets(
  selected: readonly SelectedTest[],
  env: NodeJS.ProcessEnv,
): string[] {
  const profile = env.NEXTEST_PROFILE;
  if (profile === undefined || profile === "" || profile === "default") return [];
  // `collect --diff` does not apply the rules of the repository.
  const names = new Set(selected.filter((test) => test.byRule !== true).map((test) => test.name));
  const parts: string[] = [];
  for (const name of [...names].sort()) {
    const term = `test(=${filtersetEscape(name)})`;
    const joined = parts.length === 0 ? term : `${parts[parts.length - 1]} | ${term}`;
    if (parts.length === 0 || Buffer.byteLength(joined) > maxFiltersetBytes) parts.push(term);
    else parts[parts.length - 1] = joined;
  }
  // So many tests are nearly all of them, and the command line has a limit.
  if (parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0) > maxSelectionBytes) return [];
  return parts.flatMap((part) => ["-E", part]);
}

// Strips `--no-fail-fast`, which `cargo nextest list` does not accept.
export function baselineStatusArguments(
  reportFile: string,
  nextestArgs: readonly string[],
): string[] {
  const args = nextestArgs.filter((arg) => arg !== "--no-fail-fast");
  return [
    "affected",
    "status",
    "--report-json",
    reportFile,
    // Names the changed files, which show the folder that the tool's paths start from.
    "--report-detail",
    "full",
    "--",
    ...args,
  ];
}

export type CollectionChoice = { kind: "diff" | "full"; reason: string };

/** Chooses `collect --diff` vs full collection from a `cargo affected status` report. */
// @mara implements REQ-BASELINE
export function collectionChoice(
  exit: StatusExit,
  text: string | undefined,
  stderr: string,
  threshold: number,
): CollectionChoice {
  const full = (reason: string): CollectionChoice => ({ kind: "full", reason });
  const parsed = parseStatusReport(exit, text, stderr, { failurePrefix: " (", failureSuffix: ")" });
  if (parsed.kind === "problem") return full(parsed.problem);
  if (parsed.kind === "miss") {
    const differing = parsed.differingLabels
      ? `, which differs from the stored one in ${parsed.differingLabels.join(", ")}`
      : "";
    return full(
      `the report shows no usable data: its cache status is ${parsed.status}${differing}`,
    );
  }
  const shas = Array.isArray(parsed.cache.collect_shas) ? parsed.cache.collect_shas : [];
  let behind: number | undefined;
  for (const entry of shas) {
    const sha = isRecord(entry) ? entry : undefined;
    if (sha?.relation === "equal") {
      behind = Math.max(behind ?? 0, 0);
    } else if (sha?.relation === "reachable") {
      const ahead = sha.commits_ahead;
      if (typeof ahead !== "number" || !Number.isInteger(ahead) || ahead < 0) {
        return full("cargo-affected's report names a collection without the commits since it");
      }
      behind = Math.max(behind ?? 0, ahead);
    }
  }
  if (behind === undefined) {
    return full("the report shows no usable data: HEAD reaches no collection of the baseline");
  }
  if (behind > threshold) {
    return full(
      `the oldest collection of the baseline is ${behind} ${behind === 1 ? "commit" : "commits"} behind HEAD, more than fullCollectThreshold (${threshold})`,
    );
  }
  return {
    kind: "diff",
    reason:
      behind === 0
        ? "the baseline holds usable data of HEAD"
        : `the baseline holds usable data, whose oldest collection is ${behind} ${behind === 1 ? "commit" : "commits"} behind HEAD, within fullCollectThreshold (${threshold})`,
  };
}

// `--diff` keeps old coverage rows that the new context record will vouch for, so the previous
// record must match `collected` in both directions (`ADR-AFFECTED-BASELINE-CONTEXT`).
export function previousRecordProblem(
  workspaceRoot: string,
  collected: BaselineContext,
  executableCoverage: boolean,
): string | undefined {
  const previous = readContextRecord(workspaceRoot);
  if ("problem" in previous) {
    return previous.problem.startsWith("the baseline has no record")
      ? "the baseline has no record of the context of its last collection, as on the first run or after a collection that failed or was stopped, so the coverage it holds cannot be kept"
      : `${previous.problem.replace(/; collect the baseline again$/, "")}, so the coverage it holds cannot be kept`;
  }
  if (previous.context.skipDependencyCoverage !== collected.skipDependencyCoverage) {
    return `the last collection ran ${previous.context.skipDependencyCoverage ? "with" : "without"} the option skipDependencyCoverage, so the coverage it holds cannot be kept`;
  }
  if (executableCoverage && previous.context.executables === undefined) {
    return "the last collection ran without the option executableCoverage, so the coverage it holds cannot be kept";
  }
  if (
    executableCoverage &&
    (collected.collector === undefined || previous.context.collector !== collected.collector)
  ) {
    return "another cargo-affected executable ran the last collection, which may not have collected the coverage of started binaries, so the coverage it holds cannot be kept";
  }
  const differences = contextDifferences(previous.context, collected);
  const dropped = [
    // Variables that belong by name are already checked in `contextDifferences`.
    ...Object.keys(previous.context.env)
      .filter((name) => !(name in collected.env) && !isContextVariable(name))
      .map((name) => `the variable ${name}`),
    ...Object.keys(previous.context.runtime)
      .filter((command) => !(command in collected.runtime))
      .map((command) => `the runtime input \`${command}\``),
  ].sort();
  const parts = [
    ...(differences.length === 0
      ? []
      : [`${formatList(differences)} ${differences.length === 1 ? "differs" : "differ"}`]),
    ...(dropped.length === 0
      ? []
      : [
          `the last collection had ${formatList(dropped)} among its inputs, which this one has not`,
        ]),
  ];
  return parts.length === 0
    ? undefined
    : `the last collection ran in another context, so the coverage it holds cannot be kept: ${parts.join(", and ")}`;
}

const asideSuffix = ".previous";

// Removes context record always, plus SQLite DB/-wal/-shm on full collection, leaving Cargo dirs untouched.
export function removeBeforeCollection(workspaceRoot: string, full: boolean): void {
  rmSync(join(workspaceRoot, contextRecordFile), { force: true });
  if (full) {
    for (const file of databaseFiles) {
      rmSync(join(workspaceRoot, file), { force: true });
      // Left where an earlier full collection was killed.
      rmSync(join(workspaceRoot, `${file}${asideSuffix}`), { force: true });
    }
  }
}

export interface BaselineAside {
  restore(): void;
  discard(): void;
}

/**
 * Empties the database for a full collection over a baseline that is still valid, and keeps that
 * baseline for a collection that fails. The record is gone until `restore`, so a run that is
 * killed leaves no baseline.
 */
export function setBaselineAside(workspaceRoot: string, record: BaselineContext): BaselineAside {
  const files = databaseFiles.map((file) => join(workspaceRoot, file));
  rmSync(join(workspaceRoot, contextRecordFile), { force: true });
  const discard = () => {
    for (const file of files) rmSync(`${file}${asideSuffix}`, { force: true });
  };
  discard();
  for (const file of files) if (existsSync(file)) renameSync(file, `${file}${asideSuffix}`);
  return {
    discard,
    restore() {
      for (const file of files) {
        rmSync(file, { force: true });
        if (existsSync(`${file}${asideSuffix}`)) renameSync(`${file}${asideSuffix}`, file);
      }
      writeContextRecord(workspaceRoot, record);
    },
  };
}

/**
 * Digest of what the database holds, or undefined where it cannot be read. Equal digests around a
 * failed collection show that it stored nothing. Leaves out `fingerprints.last_seen`, which
 * cargo-affected sets at each selection and reads only to evict old fingerprints.
 */
export function databaseDigest(workspaceRoot: string): string | undefined {
  const digest = queryBaseline(workspaceRoot, (connection) => {
    const hash = createHash("sha256");
    const columns = connection
      .prepare(
        `SELECT s.name AS "table", c.name AS "column" FROM sqlite_schema s, pragma_table_info(s.name) c
         WHERE s.type = 'table' AND NOT (s.name = 'fingerprints' AND c.name = 'last_seen')
         ORDER BY s.name, c.cid`,
      )
      .all() as { table: string; column: string }[];
    const byTable = new Map<string, string[]>();
    for (const { table, column } of columns) pushMap(byTable, table, column);
    const name = (text: string) => `"${text.replace(/"/g, '""')}"`;
    for (const [table, names] of byTable) {
      // quote() keeps types apart and integers exact, which JavaScript numbers do not.
      const row = names.map((column) => `quote(${name(column)})`).join(" || ',' || ");
      const select = `SELECT ${row} AS row FROM ${name(table)}`;
      hash.update(`${select}\n`);
      for (const { row } of connection.prepare(select).iterate()) hash.update(`${row}\n`);
    }
    return hash.digest("hex");
  });
  return typeof digest === "string" ? digest : undefined;
}

export interface CollectionLock {
  release(): void;
}

export type LockRefusal = { holder: number } | { problem: string };
export const takeoverMarkerFile = `${collectionLockFile}.takeover`;

export interface LockSeams {
  afterStaleRead?: () => void;
}

/**
 * Atomically acquires the workspace collection lock via temp file + `linkSync`.
 * Stale locks (dead PID) are taken over under `takeoverMarkerFile` after re-reading the lock
 * so racing contenders cannot both hold it; an orphaned marker beside no lock is harmless.
 */
export function takeCollectionLock(
  workspaceRoot: string,
  pid = process.pid,
  seams: LockSeams = {},
): CollectionLock | LockRefusal {
  const file = join(workspaceRoot, collectionLockFile);
  const marker = join(workspaceRoot, takeoverMarkerFile);
  mkdirSync(dirname(file), { recursive: true });
  const lock: CollectionLock = {
    release: () => {
      if (readQuietly(file) === String(pid)) rmSync(file, { force: true });
    },
  };
  const refuse = (raw: string | undefined, problem: string): LockRefusal => {
    const other = parsePid(raw);
    return other !== undefined ? { holder: other } : { problem };
  };
  if (createWhole(file, pid)) return lock;
  const seen = readQuietly(file);
  const holder = parsePid(seen);
  if (holder !== undefined && runs(holder)) return { holder };
  seams.afterStaleRead?.();
  if (!createWhole(marker, pid)) {
    return {
      problem: `another collection is taking over the lock ${collectionLockFile} of a collection that ended, or one was stopped while it did and left ${takeoverMarkerFile}. Run the target again; if it keeps failing and no collection runs in this checkout, remove both files`,
    };
  }
  try {
    const now = readQuietly(file);
    if (now !== seen) {
      return refuse(
        now,
        `the lock ${collectionLockFile} changed while this collection took it over. Run the target again`,
      );
    }
    rmSync(file, { force: true });
    if (createWhole(file, pid)) return lock;
    return refuse(
      readQuietly(file),
      `another collection took the lock ${collectionLockFile} first. Run the target again`,
    );
  } finally {
    if (readQuietly(marker) === String(pid)) rmSync(marker, { force: true });
  }
}

// Writes `pid` to a unique temp file then hard-links to `file` so creation is atomic and fails on EEXIST.
function createWhole(file: string, pid: number): boolean {
  const own = `${file}.${pid}.${process.hrtime.bigint()}`;
  writeFileSync(own, `${pid}\n`);
  try {
    linkSync(own, file);
    return true;
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(own, { force: true });
  }
}

function parsePid(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const pid = Number.parseInt(text, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function readQuietly(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}
