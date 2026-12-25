import { HARNESS_TIMEOUT } from "./environment";
import { FileChanges, FixtureName } from "./fixtures";
import { FixtureWorkspace, TaskHash } from "./workspace";

export type Verdict = "must differ" | "must not differ";

export interface WorkspaceState {
  files?: FileChanges;
  env?: Record<string, string | undefined>;
  overrides?: Record<string, unknown>;
  prepare?: (workspace: FixtureWorkspace, env: Record<string, string | undefined>) => unknown;
}

export interface CacheKeyRow {
  change: string;
  fixture: FixtureName;
  base?: WorkspaceState;
  before?: WorkspaceState;
  after: WorkspaceState;
  keys: Record<string, Verdict>;
  lockfileTask?: boolean;
}

export interface CacheKeyOutcome {
  task: string;
  verdict: Verdict;
  before: TaskHash;
  after: TaskHash;
  holds: boolean;
}

const fnIds = new WeakMap<Function, number>();
let nextFnId = 0;

function serializeValue(value: unknown): string {
  if (typeof value === "function") {
    let id = fnIds.get(value);
    if (id === undefined) {
      id = ++nextFnId;
      fnIds.set(value, id);
    }
    return `fn#${id}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(serializeValue).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${serializeValue(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

// Cache key for pure `before` states (no prepare hook or lockfile task) to reuse identical baseline hashes.
function beforeCacheKey(row: CacheKeyRow): string | undefined {
  if (row.lockfileTask || row.base?.prepare || row.before?.prepare) {
    return undefined;
  }
  return serializeValue({
    fixture: row.fixture,
    baseFiles: row.base?.files ?? null,
    beforeFiles: row.before?.files ?? null,
    env: { ...row.base?.env, ...row.before?.env },
    overrides: { ...row.base?.overrides, ...row.before?.overrides },
  });
}

export async function compareCacheKeys(
  row: CacheKeyRow,
  beforeCache?: Map<string, Record<string, TaskHash>>,
): Promise<CacheKeyOutcome[]> {
  const tasks = Object.keys(row.keys);
  const state = (part: WorkspaceState | undefined) => ({
    env: { ...row.base?.env, ...part?.env },
    overrides: { ...row.base?.overrides, ...part?.overrides },
  });
  const cacheKey = beforeCache ? beforeCacheKey(row) : undefined;
  const cachedEntry = cacheKey !== undefined ? beforeCache?.get(cacheKey) : undefined;
  const missingBeforeTasks =
    cachedEntry !== undefined ? tasks.filter((task) => !(task in cachedEntry)) : tasks;

  if (cachedEntry !== undefined && missingBeforeTasks.length === 0) {
    const workspace = FixtureWorkspace.create(row.fixture, row.base?.files, row.after.files);
    try {
      const { env } = state(row.after);
      await row.base?.prepare?.(workspace, env);
      await row.after.prepare?.(workspace, env);
      const after = await workspace.hashTasks(tasks, state(row.after));
      return outcomes(row, tasks, cachedEntry, after);
    } finally {
      workspace.remove();
    }
  }

  const workspace = FixtureWorkspace.create(row.fixture, row.base?.files, row.before?.files);
  const prepared = async (part: WorkspaceState | undefined, requested: string[]) => {
    const { env } = state(part);
    await row.base?.prepare?.(workspace, env);
    await part?.prepare?.(workspace, env);
    if (row.lockfileTask) {
      await runLockfileTasks(workspace, env);
    }
    return workspace.hashTasks(requested, state(part));
  };
  try {
    const freshBefore = await prepared(row.before, missingBeforeTasks);
    const before = cachedEntry ? { ...cachedEntry, ...freshBefore } : freshBefore;
    if (cacheKey !== undefined && beforeCache !== undefined) {
      beforeCache.set(cacheKey, before);
    }
    workspace.reset(row.base?.files, row.after.files);
    const after = await prepared(row.after, tasks);
    return outcomes(row, tasks, before, after);
  } finally {
    workspace.remove();
  }
}

function outcomes(
  row: CacheKeyRow,
  tasks: string[],
  before: Record<string, TaskHash>,
  after: Record<string, TaskHash>,
): CacheKeyOutcome[] {
  return tasks.map((task) => {
    const verdict = row.keys[task];
    const differ = before[task].value !== after[task].value;
    return {
      task,
      verdict,
      before: before[task],
      after: after[task],
      holds: differ === (verdict === "must differ"),
    };
  });
}

export async function runLockfileTasks(
  workspace: FixtureWorkspace,
  env: Record<string, string | undefined> = {},
): Promise<void> {
  const { status, output } = await workspace.nx(
    ["run-many", "-t", "lockfile", "--output-style=static"],
    env,
  );
  if (status !== 0) {
    throw new Error(`The lockfile tasks failed in ${workspace.root}:\n${output}`);
  }
}

export async function expectCacheKeys(
  row: CacheKeyRow,
  beforeCache?: Map<string, Record<string, TaskHash>>,
): Promise<void> {
  const failures = (await compareCacheKeys(row, beforeCache)).filter((outcome) => !outcome.holds);
  if (failures.length > 0) {
    throw new Error(failures.map((outcome) => explain(row, outcome)).join("\n\n"));
  }
}

const fileBeforeCache = new Map<string, Record<string, TaskHash>>();

/** Checks one row and shares the hashes before the change with the other rows of the file. */
export const expectCacheKeysInFile = (row: CacheKeyRow): Promise<void> =>
  expectCacheKeys(row, fileBeforeCache);

export function describeCacheKeyMatrix(title: string, rows: CacheKeyRow[]): void {
  describe(title, () => {
    it.each(rows)("$change", expectCacheKeysInFile, HARNESS_TIMEOUT);
  });
}

function explain(row: CacheKeyRow, outcome: CacheKeyOutcome): string {
  if (outcome.verdict === "must differ") {
    return `The key of ${outcome.task} must differ after ${row.change}, but both states hash to ${outcome.before.value}.`;
  }
  const changed = changedInputs(outcome.before.details, outcome.after.details);
  return [
    `The key of ${outcome.task} must not differ after ${row.change}, but it changed from ${outcome.before.value} to ${outcome.after.value}.`,
    `Inputs whose hash changed: ${changed.length > 0 ? changed.join(", ") : "none reported"}`,
  ].join("\n");
}

function changedInputs(before: unknown, after: unknown, path = ""): string[] {
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) =>
      changedInputs(before[key], after[key], path === "" ? key : `${path} > ${key}`),
    );
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
