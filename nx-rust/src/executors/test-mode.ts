import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareText, errorCode, isRecord, messageOf } from "../common";
import { commandIdVariable, workspaceSegment } from "../graph/lockfile-task";

export const testModeVariable = "NX_RUST_TEST_MODE";
export const baselineDatabase = join("target", "affected", "coverage.db");
export const contextRecordFile = join("target", "affected", "nx-rust-context.json");

const ciTrueVars = "TF_BUILD GITHUB_ACTIONS BUILDKITE CIRCLECI CIRRUS_CI TRAVIS".split(" ");
const ciTruthyVars =
  "CI bamboo.buildKey bamboo_buildKey CODEBUILD_BUILD_ID GITLAB_CI HEROKU_TEST_RUN_ID BUILD_ID BUILD_NUMBER BUILD_BUILDID TEAMCITY_VERSION JENKINS_URL HUDSON_URL".split(
    " ",
  );

// Mirrors Nx 24 `isCI` (`nx/src/utils/is-ci`) without loading Nx in the mode-probe process.
export function nxDetectsCI(env: NodeJS.ProcessEnv): boolean {
  if (env.CI === "false") return false;
  return (
    ciTrueVars.some((name) => env[name] === "true") ||
    ciTruthyVars.some((name) => Boolean(env[name]))
  );
}

export type AskedTestMode =
  | { kind: "full"; reason: string }
  | { kind: "affected"; reason: string }
  | { kind: "invalid"; value: string };

export function askedTestMode(env: NodeJS.ProcessEnv): AskedTestMode {
  const value = env[testModeVariable];
  if (value === undefined) {
    return nxDetectsCI(env)
      ? { kind: "full", reason: `Nx detects CI and ${testModeVariable} is not set` }
      : { kind: "affected", reason: `${testModeVariable} is not set and Nx detects no CI` };
  }
  if (value === "full" || value === "affected") {
    return { kind: value, reason: `${testModeVariable} is "${value}"` };
  }
  return { kind: "invalid", value };
}

export type BaselineCommits = { commits: string[] } | { problem: string };

export interface BaselineReadSteps {
  beforeOpen?(): void;
}

/**
 * Reads distinct `collect_sha` commits from `target/affected/coverage.db` via `node:sqlite`.
 * Opens with `immutable=1` and `readOnly: true` so reading never creates `-wal`/`-shm` files;
 * because immutable mode ignores WAL and takes no lock, rejects any `-wal` presence or file
 * stat change (size/mtime/inode) before or after the query.
 */
export function baselineCommits(
  workspaceRoot: string,
  steps: BaselineReadSteps = {},
): BaselineCommits {
  const fail = (problem: string): BaselineCommits => ({ problem });
  const database = join(workspaceRoot, baselineDatabase);
  const wal = `${database}-wal`;
  const unsettled = `the coverage baseline in ${baselineDatabase} has a -wal file beside it, as while a collection runs or after one was interrupted`;
  const before = fileState(database);
  if (before === undefined)
    return fail(`there is no coverage baseline: ${baselineDatabase} does not exist`);
  if (existsSync(wal)) return fail(unsettled);
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = require("node:sqlite") as typeof import("node:sqlite");
  } catch {
    return fail(
      `this Node.js has no node:sqlite, with which @convesoft/nx-rust reads the coverage baseline in ${baselineDatabase}`,
    );
  }
  steps.beforeOpen?.();
  let values: unknown[];
  try {
    const location = pathToFileURL(database);
    location.searchParams.set("immutable", "1");
    const connection = new sqlite.DatabaseSync(location, { readOnly: true });
    try {
      values = connection
        .prepare("SELECT DISTINCT collect_sha FROM test_regions")
        .all()
        .map((row) => (row as Record<string, unknown>).collect_sha);
    } finally {
      connection.close();
    }
  } catch (error) {
    return fail(
      `the coverage baseline in ${baselineDatabase} could not be read (${messageOf(error)})`,
    );
  }
  if (existsSync(wal)) return fail(unsettled);
  if (fileState(database) !== before) {
    return fail(`the coverage baseline in ${baselineDatabase} changed while it was read`);
  }
  const commits = [...new Set(values)];
  if (commits.length === 0)
    return fail(`the coverage baseline in ${baselineDatabase} holds no coverage`);
  if (
    !commits.every(
      (commit): commit is string => typeof commit === "string" && /^[0-9a-f]+$/.test(commit),
    )
  ) {
    return fail(
      `the coverage baseline in ${baselineDatabase} names a commit that is no hexadecimal object name`,
    );
  }
  return { commits: commits.sort(compareText) };
}

function fileState(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

export type TestMode =
  | { kind: "full"; reason: string }
  | { kind: "affected"; commits: string[]; executables?: string[]; reason: string }
  | { kind: "invalid"; value: string };

/** Resolves test mode from `env` and the workspace's coverage baseline. */
// @mara implements REQ-TEST-MODE-KEY
// @mara implements REQ-AFFECTED-TESTS
export function testMode(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  steps: BaselineReadSteps = {},
): TestMode {
  const asked = askedTestMode(env);
  if (asked.kind !== "affected") return asked;
  const baseline = baselineCommits(workspaceRoot, steps);
  if ("problem" in baseline) {
    return { kind: "full", reason: `${asked.reason}, but ${baseline.problem}` };
  }
  const executables = recordedExecutables(workspaceRoot);
  return {
    kind: "affected",
    commits: baseline.commits,
    ...(executables.length === 0 ? {} : { executables }),
    reason: asked.reason,
  };
}

/** The crates that the context record names in `executables`; the selection validates the record. */
function recordedExecutables(workspaceRoot: string): string[] {
  try {
    const record: unknown = JSON.parse(
      readFileSync(join(workspaceRoot, contextRecordFile), "utf8"),
    );
    const names = isRecord(record) ? record.executables : undefined;
    return Array.isArray(names) && names.every((name) => typeof name === "string") ? names : [];
  } catch {
    return [];
  }
}

// Invalid values include the value itself so `NX_CACHE_FAILURES=true` never restores them for a valid mode.
export function testModeText(mode: TestMode): string {
  if (mode.kind === "full") return "full";
  if (mode.kind === "affected") {
    // These crates narrow the selection, so a run without them must not restore this one's result.
    const executables = mode.executables ? `;executables=${mode.executables.join(",")}` : "";
    return `affected:${mode.commits.join(",")}${executables}`;
  }
  return `invalid ${testModeVariable}=${JSON.stringify(mode.value)}`;
}

export function invalidTestModeMessage(task: string, value: string): string {
  return `${task}: ${testModeVariable} is ${JSON.stringify(value)}, but it can only be "full", which runs the whole suite, or "affected", which runs the tests that a change can affect. Set it to one of the two, or unset it: a run then selects on a developer's machine and runs the whole suite where Nx detects CI. The task does not run, so that Nx stores no result for it.`;
}

export function testModeNote(
  task: string,
  mode: TestMode,
  optedOut: boolean,
  testTarget?: string,
): string | undefined {
  if (mode.kind === "invalid") return undefined;
  const text = testModeText(mode);
  if (testTarget !== undefined) {
    return `${task}: runs the test target ${JSON.stringify(testTarget)} that its option test names, as in test mode full, and selects no affected tests; the test mode is ${text}.`;
  }
  if (optedOut) {
    return `${task}: runs the full suite, because its option affectedTests is false; the test mode is ${text}.`;
  }
  return mode.kind === "full"
    ? `${task}: runs the full suite in test mode full, because ${mode.reason}.`
    : `${task}: test mode ${text}, because ${mode.reason}.`;
}

// Stored under `.nx/workspace-data` (ignored by Nx's file map) and cleaned up by `postTasksExecution`.
export const testModeRecordRoot = ".nx/workspace-data/nx-rust/test-mode";
const printedFile = "printed";
const subsetFile = "subsets";

export function commandIdOf(env: NodeJS.ProcessEnv): string | undefined {
  const id = (env[commandIdVariable] ?? "").replace(/[^A-Za-z0-9-]/g, "");
  return id === "" ? undefined : id;
}

export function testModeRecordFolder(
  repositoryRoot: string,
  workspaceRoot: string,
  commandId: string,
): string {
  return join(
    repositoryRoot,
    testModeRecordRoot,
    commandId,
    workspaceSegment(workspaceRoot || "."),
  );
}

function recordLines(file: string): string[] | undefined {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? [] : undefined;
  }
}

function appendRecord(folder: string, file: string, line: string): boolean {
  try {
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, file), line);
    return true;
  } catch {
    return false;
  }
}

export function neverRestored(): string {
  return `unrestorable ${randomBytes(16).toString("hex")}`;
}

/**
 * Evaluates and records the test mode key for Nx hashing. Returns `neverRestored()` if another
 * task in this command ran a subset in a different mode (protecting post-run re-hashing) or if
 * the command record cannot be written.
 */
function recordFolder(
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
  workspaceRoot: string,
): string | undefined {
  const id = commandIdOf(env);
  return id === undefined ? undefined : testModeRecordFolder(repositoryRoot, workspaceRoot, id);
}

export function printedTestMode(
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
  workspaceRoot: string,
  steps: BaselineReadSteps = {},
): string {
  const text = testModeText(testMode(env, join(repositoryRoot, workspaceRoot), steps));
  const folder = recordFolder(env, repositoryRoot, workspaceRoot);
  if (folder === undefined) return text;
  const subsets = recordLines(join(folder, subsetFile));
  const printed =
    subsets === undefined || subsets.some((subset) => subset !== text) ? neverRestored() : text;
  return appendRecord(folder, printedFile, `${askedTestMode(env).kind}\t${printed}\n`)
    ? printed
    : neverRestored();
}

/**
 * Verifies every test mode hashed by Nx in this command matches the executor's `text`
 * (`REQ-TEST-MODE-KEY`); all evaluations count because Nx invokes the probe without task identity.
 */
// @mara implements REQ-TEST-MODE-KEY
export function hashedModeProblem(
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
  workspaceRoot: string,
  text: string,
): string | undefined {
  const folder = recordFolder(env, repositoryRoot, workspaceRoot);
  if (folder === undefined) {
    return `this run has no command id from the preTasksExecution hook of @convesoft/nx-rust, so the plugin cannot see which test mode Nx put into the task's cache key`;
  }
  const lines = recordLines(join(folder, printedFile));
  if (lines === undefined) {
    return `the record of the test modes that Nx hashed for this nx command cannot be read`;
  }
  const hashed = [...new Set(lines.map((line) => line.split("\t")[1] ?? ""))];
  if (hashed.length === 0) {
    return `the mode command recorded no test mode for this nx command, so the plugin cannot see which one Nx put into the task's cache key`;
  }
  const other = hashed.filter((value) => value !== text);
  if (other.length === 0) return undefined;
  const described = other
    .map((value) => (value.startsWith("unrestorable ") ? "that is never restored" : value))
    .join(" and ");
  return `the tasks of this workspace in this nx command were hashed in different test modes: Nx hashed one with ${described}, while the baseline now gives ${text} to this task, as where the tasks' environments ask for different modes or a collection created or changed the baseline after hashing, and a subset must not be stored under a key that may say otherwise`;
}

export function recordSubset(
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
  workspaceRoot: string,
  text: string,
): boolean {
  const folder = recordFolder(env, repositoryRoot, workspaceRoot);
  return folder !== undefined && appendRecord(folder, subsetFile, `${text}\n`);
}
