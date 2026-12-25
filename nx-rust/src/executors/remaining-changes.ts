import type { ExecutorContext } from "@nx/devkit";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { formatList } from "../common";
import {
  type AffectedReport,
  firstReasons,
  gitChangedFiles,
  gitHead,
  gitHolds,
  packageOf,
  type ReportedFile,
  usableCollections,
  widenSelection,
} from "./affected";
import type { InputPlacement } from "./affected-inputs";
import { projectsOfMembers, wideningContext } from "./affected-run";
import { withoutManifestComments } from "./manifest-comments";
import { type CoveragePaths, queryBaseline, reportedPathsProblem } from "./coverage-paths";

/** What the check of a `--diff` collection reads besides the baseline and git. */
export interface DiffCollection {
  context: ExecutorContext;
  cwd: string;
  /** The Cargo workspace relative to the repository root. */
  workspaceRoot: string;
  env: NodeJS.ProcessEnv;
  members: readonly CargoPackage[];
  paths: CoveragePaths;
  /** The report of `cargo affected status` before the collection. */
  report: AffectedReport;
  /** The inputs of the workspace's test tasks, for each name of a test target. */
  placements: ReadonlyMap<string, InputPlacement>;
}

interface StoredTest {
  commits: Set<string>;
  files: Set<string>;
}

/**
 * Why affected runs take every test of a crate after a `--diff` collection, for changes that were
 * committed since a collection whose tests `--diff` keeps. Only a full collection takes these
 * changes out of the range that affected runs compare. Leaves out what a full collection does not
 * change: uncommitted files, crates that opted out, and crates without coverage, whose tests are
 * new in every run. Leaves out the tests that cargo-affected's own rules select, too.
 *
 * @param stage `before` predicts the baseline that `--diff` leaves; `after` reads it
 * @param executables the crates whose started binaries the baseline's coverage follows
 */
// @mara implements REQ-BASELINE
// @mara implements ADR-FULL-BASELINE-COLLECTION
export function remainingChanges(
  collection: DiffCollection,
  stage: "before" | "after",
  executables: readonly string[],
): { reason: string | undefined } | { problem: string } {
  const { context, cwd, workspaceRoot, env, members, paths, report } = collection;
  const none = { reason: undefined };
  const usable = usableCollections(report);
  const head = gitHead(cwd, env);
  if (typeof head !== "string") return head;
  // cargo-affected reads no rows of another environment or of commits that the repository lacks.
  const tests = storedTests(cwd, new Set([...usable, head]), report.fingerprint);
  if ("problem" in tests) return tests;
  const selected = new Set(
    report.selected
      .filter((test) => test.byRule !== true)
      .map((test) => testKey(test.binary, test.name)),
  );
  const kept = [...tests.entries()]
    .filter(([key]) => stage === "after" || !selected.has(key))
    .map(([, test]) => test);
  const keptCommits = new Set(kept.flatMap((test) => [...test.commits]));
  const commits = usable.filter((commit) => keptCommits.has(commit));
  if (commits.length === 0) return none;
  const leaves = "cargo affected collect --diff leaves affected runs taking";
  const changed = gitChangedFiles(cwd, context.root, commits, env, "HEAD");
  if ("problem" in changed) {
    return {
      reason: `${leaves} the full suite: git cannot name the changed files: ${changed.problem}`,
    };
  }
  if (changed.files.length === 0) return none;

  const keptFiles = new Set(kept.flatMap((test) => [...test.files]));
  const covered =
    stage === "after"
      ? (path: string) => keptFiles.has(path)
      : coveredAfterDiff(collection, usable, keptFiles);
  if (typeof covered !== "function") return covered;
  const expected: AffectedReport = {
    ...report,
    changedFiles: filesNamedSince(report, commits, changed.added, paths).map(({ path }) => ({
      path,
      trackedByCoverage: covered(path),
    })),
    selected: [],
  };
  const workspaceFolder = workspaceRoot === "." ? "" : workspaceRoot.split(sep).join("/");
  const unread = reportedPathsProblem(expected, changed.files, workspaceFolder, paths);
  if (unread !== undefined) return { reason: `${leaves} the full suite: ${unread}` };

  const withCoverage = new Set([...tests.keys()].map((key) => packageOf(key.split("\0")[0])));
  const projects = projectsOfMembers(context, members, workspaceRoot);
  const whole = new Set<string>();
  const reasons = new Set<string>();
  for (const [testTarget, placement] of collection.placements) {
    const crates = members.flatMap(({ name }) => {
      const project = projects.get(name);
      const target =
        project === undefined || !placement.inputs.has(project)
          ? undefined
          : context.projectsConfigurations?.projects?.[project]?.targets?.[testTarget];
      return target === undefined ||
        target.options?.affectedTests === false ||
        !withCoverage.has(name)
        ? []
        : [{ name, optedOut: false }];
    });
    const widening = wideningContext({
      context,
      workspaceMembers: members,
      workspaceFolder,
      paths,
      placement,
      projects,
      testTarget,
      crates,
      executables,
    });
    const widened = widenSelection(
      expected,
      withoutManifestComments(changed.files, widening, { cwd, commits, upTo: "HEAD" }, env),
      widening,
    );
    if (widened.kind === "full") return { reason: `${leaves} the full suite: ${widened.reason}` };
    for (const [name, selection] of widened.crates) {
      if (selection.kind !== "all") continue;
      whole.add(name);
      for (const reason of selection.reasons) reasons.add(reason);
    }
  }
  if (whole.size === 0) return none;
  // One file can have a reason for each crate; name as many files as fit.
  const byFile = changed.files.flatMap(
    (path) => [...reasons].find((reason) => reason.startsWith(`${path} changed, `)) ?? [],
  );
  return {
    reason: `${leaves} all tests of ${formatList([...whole].sort())}: ${firstReasons(byFile)}`,
  };
}

/**
 * The files that cargo-affected names once only `commits` hold tests: those with changed lines
 * since one of them, and those that one of them did not hold. It leaves out others that git lists,
 * such as a file whose mode alone changed.
 *
 * @param added relative to the top of the git repository
 */
export function filesNamedSince(
  report: AffectedReport,
  commits: readonly string[],
  added: readonly string[],
  paths: CoveragePaths,
): ReportedFile[] {
  const missing = new Set(added);
  const beforePath = paths.stored === paths.gitPrefix ? "" : paths.gitPrefix;
  return report.changedFiles.filter(
    ({ path, hunkCommits }) =>
      missing.has(beforePath + path) || hunkCommits?.some((sha) => commits.includes(sha)) === true,
  );
}

/**
 * Predicts which files have coverage after `--diff`. A deleted file has it only from tests that
 * `--diff` keeps. A file that a collection already held without coverage is not expected to gain
 * any. A new file is, because its tests are due; the check after the collection sees if it did not.
 */
function coveredAfterDiff(
  { cwd, env, paths, report }: DiffCollection,
  commits: readonly string[],
  keptFiles: ReadonlySet<string>,
): ((path: string) => boolean) | { problem: string } {
  const covered = new Set(keptFiles);
  const unseen: string[] = [];
  for (const { path, trackedByCoverage } of report.changedFiles) {
    if (!path.endsWith(".rs") || !path.startsWith(paths.stored)) continue;
    if (!existsSync(join(cwd, path.slice(paths.stored.length)))) continue;
    if (trackedByCoverage) covered.add(path);
    else unseen.push(path);
  }
  const held = gitHolds(
    cwd,
    unseen.flatMap((path) =>
      commits.map((commit) => `${commit}:${paths.gitPrefix}${path.slice(paths.stored.length)}`),
    ),
    env,
  );
  if ("problem" in held) return held;
  unseen.forEach((path, index) => {
    const from = index * commits.length;
    if (!held.present.slice(from, from + commits.length).includes(true)) covered.add(path);
  });
  return (path) => covered.has(path);
}

const testKey = (binary: string, name: string) => `${binary}\0${name}`;

/** Whether git lists uncommitted or untracked files, with which cargo-affected refuses to collect. */
export function hasUncommittedFiles({ context, cwd, env }: DiffCollection): boolean {
  const uncommitted = gitChangedFiles(cwd, context.root, ["HEAD"], env);
  return "problem" in uncommitted || uncommitted.files.length > 0;
}

function storedTests(
  workspaceRoot: string,
  commits: ReadonlySet<string>,
  fingerprint: string | undefined,
): Map<string, StoredTest> | { problem: string } {
  return queryBaseline(workspaceRoot, (connection) => {
    const tests = new Map<string, StoredTest>();
    const rows = connection.prepare(
      "SELECT DISTINCT binary_id, test_name, collect_sha, source_file FROM test_regions WHERE ? IS NULL OR env_fingerprint = ?",
    );
    for (const row of rows.iterate(fingerprint ?? null, fingerprint ?? null)) {
      if (!commits.has(String(row.collect_sha))) continue;
      const key = testKey(String(row.binary_id), String(row.test_name));
      const test = tests.get(key) ?? { commits: new Set<string>(), files: new Set<string>() };
      tests.set(key, test);
      test.commits.add(String(row.collect_sha));
      test.files.add(String(row.source_file));
    }
    return tests;
  });
}
