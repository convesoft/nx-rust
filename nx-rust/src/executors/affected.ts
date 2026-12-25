import { spawnSync } from "node:child_process";
import { posix, relative, sep } from "node:path";
import { compareText, formatList, isRecord, messageOf } from "../common";
import { plainLine } from "./cargo-output";
import { maxFiltersetBytes } from "./command";

export interface SelectedTest {
  binary: string;
  name: string;
  /** Selected by a rule of the repository, which `collect --diff` does not apply. */
  byRule?: true;
}

export interface ReportedFile {
  path: string;
  trackedByCoverage: boolean;
  /** The collections since which lines of the file changed; none for a new file. */
  hunkCommits?: string[];
}

export interface AffectedReport {
  /** The environment whose rows the selection reads. */
  fingerprint?: string;
  collectShas: { sha: string; relation: string }[];
  changedFiles: ReportedFile[];
  selected: SelectedTest[];
}

export interface StatusExit {
  code: number | null;
  signal?: string | null;
  failure?: string;
}

export type ParsedStatusReport =
  | { kind: "ok"; root: Record<string, unknown>; cache: Record<string, unknown> }
  | { kind: "miss"; status: string; differingLabels?: string[] }
  | { kind: "problem"; problem: string };

export function stderrTail(stderr: string): string {
  return stderr
    .trim()
    .split("\n")
    .slice(-3)
    .map((line) => plainLine(line).trim())
    .join(" ");
}

/** Validates exit status, schema 1 JSON, and cache hit status of a `cargo affected status` report. */
export function parseStatusReport(
  exit: StatusExit,
  text: string | undefined,
  stderr: string,
  options: { failurePrefix: string; failureSuffix?: string; includeJsonError?: boolean },
): ParsedStatusReport {
  const fail = (problem: string): ParsedStatusReport => ({ kind: "problem", problem });
  if (exit.failure !== undefined) {
    return fail(
      `cargo affected status could not run${options.failurePrefix}${exit.failure}${options.failureSuffix ?? ""}`,
    );
  }
  if (exit.code !== 0) {
    const tail = stderrTail(stderr);
    return fail(
      `cargo affected status ${exit.signal ? `was stopped by ${exit.signal}` : `exited with status ${exit.code}`}${tail === "" ? "" : ` (${tail})`}`,
    );
  }
  if (text === undefined) return fail("cargo affected status wrote no report");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return fail(
      `cargo-affected's report is no JSON${options.includeJsonError ? ` (${messageOf(error)})` : ""}`,
    );
  }
  const root = isRecord(data) ? data : undefined;
  if (root?.schema_version !== 1) {
    return fail(
      `cargo-affected's report has the schema_version ${JSON.stringify(root?.schema_version ?? null)}, and this version of @convesoft/nx-rust reads only 1`,
    );
  }
  const cache = isRecord(root.cache) ? root.cache : undefined;
  const status = cache?.status;
  if (cache === undefined || (status !== "hit-exact" && status !== "hit-with-divergence")) {
    const first = Array.isArray(cache?.stored_fingerprints)
      ? cache.stored_fingerprints[0]
      : undefined;
    const raw =
      status === "miss-fingerprint" && isRecord(first) ? first.differing_labels : undefined;
    const differingLabels =
      Array.isArray(raw) &&
      raw.length > 0 &&
      raw.every((label): label is string => typeof label === "string")
        ? raw
        : undefined;
    return {
      kind: "miss",
      status: typeof status === "string" ? status : JSON.stringify(status ?? null),
      differingLabels,
    };
  }
  return { kind: "ok", root, cache };
}

function parseList<T>(
  value: unknown,
  missing: string,
  invalid: string,
  parse: (entry: Record<string, unknown>) => T | undefined,
): T[] | { problem: string } {
  if (!Array.isArray(value)) return { problem: missing };
  const items: T[] = [];
  for (const entry of value) {
    const item = isRecord(entry) ? parse(entry) : undefined;
    if (item === undefined) return { problem: invalid };
    items.push(item);
  }
  return items;
}

/** Reads a schema-1 `cargo affected status --report-json --report-detail full` report. */
// @mara implements REQ-AFFECTED-TESTS
export function readAffectedReport(
  exit: StatusExit,
  text: string | undefined,
  stderr: string,
): { report: AffectedReport } | { problem: string } {
  const parsed = parseStatusReport(exit, text, stderr, {
    failurePrefix: ": ",
    includeJsonError: true,
  });
  if (parsed.kind === "problem") return { problem: parsed.problem };
  if (parsed.kind === "miss") {
    const differing = parsed.differingLabels
      ? `, which differs from the baseline's in ${formatList(parsed.differingLabels)}`
      : "";
    return {
      problem: `cargo-affected cannot select with the baseline: its cache status is ${parsed.status}${differing}`,
    };
  }
  const selection = isRecord(parsed.root.selection) ? parsed.root.selection : undefined;
  const selected = parseList<SelectedTest>(
    selection?.selected_tests,
    "cargo-affected's report holds no list of selected tests",
    "cargo-affected's report names a selected test without binary_id or test_name",
    (e) =>
      typeof e.binary_id === "string" && typeof e.test_name === "string"
        ? {
            binary: e.binary_id,
            name: e.test_name,
            ...(e.kind === "config_rule" ? { byRule: true as const } : {}),
          }
        : undefined,
  );
  if ("problem" in selected) return selected;
  const changedFiles = parseList<ReportedFile>(
    selection?.changed_files,
    "cargo-affected's report holds no list of changed files",
    "cargo-affected's report names a changed file without path or tracked_by_coverage",
    (e) =>
      typeof e.path === "string" && typeof e.tracked_by_coverage === "boolean"
        ? {
            path: e.path,
            trackedByCoverage: e.tracked_by_coverage,
            ...hunkCommits(e.hunks_by_sha),
          }
        : undefined,
  );
  if ("problem" in changedFiles) return changedFiles;
  const collectShas = parseList<{ sha: string; relation: string }>(
    parsed.cache.collect_shas,
    "cargo-affected's report names no collections (cache.collect_shas)",
    "cargo-affected's report names a collection without sha or relation",
    (e) =>
      typeof e.sha === "string" && typeof e.relation === "string"
        ? { sha: e.sha, relation: e.relation }
        : undefined,
  );
  if ("problem" in collectShas) return collectShas;
  const fingerprint = parsed.cache.current_fingerprint;
  return {
    report: {
      ...(typeof fingerprint === "string" ? { fingerprint } : {}),
      collectShas,
      changedFiles,
      selected,
    },
  };
}

function hunkCommits(value: unknown): { hunkCommits?: string[] } {
  const commits = (Array.isArray(value) ? value : []).flatMap((entry) =>
    isRecord(entry) && typeof entry.sha === "string" ? [entry.sha] : [],
  );
  return commits.length === 0 ? {} : { hunkCommits: commits };
}

export function usableCollections(report: AffectedReport): string[] {
  return report.collectShas
    .filter((entry) => entry.relation === "equal" || entry.relation === "reachable")
    .map((entry) => entry.sha);
}

export function collectionsProblem(
  report: AffectedReport,
  commits: readonly string[],
): string | undefined {
  const known = new Set(commits);
  const unknown = report.collectShas.map((entry) => entry.sha).filter((sha) => !known.has(sha));
  return unknown.length === 0
    ? undefined
    : `cargo-affected's report rests on the collection ${formatList(unknown)}, which the baseline did not hold when the task started, so a collection changed it meanwhile`;
}

// Strips run-only nextest flags (`--no-fail-fast`, `--no-tests`) because cargo-affected forwards to `nextest list`.
export function affectedStatusArguments(runArgs: readonly string[], reportFile: string): string[] {
  const tail = runArgs
    .slice(2)
    .filter((arg) => arg !== "--no-fail-fast" && !arg.startsWith("--no-tests"));
  return [
    "affected",
    "status",
    "--report-json",
    reportFile,
    "--report-detail",
    "full",
    "--",
    ...tail,
  ];
}

// Appends `diff.relative=true` after existing `GIT_CONFIG_<n>` entries; without it cargo-affected
// 0.4.1 selects nothing when the Cargo workspace lives below the git repository root. Later builds
// set the option themselves.
export function diffRelativeVariables(env: NodeJS.ProcessEnv): Record<string, string> {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "diff.relative",
    [`GIT_CONFIG_VALUE_${n}`]: "true",
  };
}

/** The folder `cwd` relative to the top of its git repository, as git spells it; empty at the top. */
export function gitPrefix(cwd: string, env: NodeJS.ProcessEnv): string | { problem: string } {
  const run = git(["rev-parse", "--show-prefix"], cwd, env);
  return "problem" in run ? run : run.stdout.replace(/\n$/, "");
}

export function gitHead(cwd: string, env: NodeJS.ProcessEnv): string | { problem: string } {
  const run = git(["rev-parse", "HEAD"], cwd, env);
  return "problem" in run ? run : run.stdout.trim();
}

/** The content of `<commit>:<path>`. */
export function gitText(
  cwd: string,
  object: string,
  env: NodeJS.ProcessEnv,
): string | { problem: string } {
  const run = git(["cat-file", "blob", object], cwd, env);
  return "problem" in run ? run : run.stdout;
}

/** Whether git holds each `<commit>:<path>`, in the order of `objects`. */
export function gitHolds(
  cwd: string,
  objects: readonly string[],
  env: NodeJS.ProcessEnv,
): { present: boolean[] } | { problem: string } {
  if (objects.length === 0) return { present: [] };
  const run = git(["cat-file", "--batch-check"], cwd, env, `${objects.join("\n")}\n`);
  if ("problem" in run) return run;
  const lines = run.stdout.split("\n");
  return { present: objects.map((_, index) => / blob \d+$/.test(lines[index] ?? "")) };
}

export interface ChangedFiles {
  /** The same files as git names them, relative to `top`. */
  fromTop: string[];
  /** Those of `fromTop` that one of the commits did not hold. */
  added: string[];
  files: string[];
  top: string;
}

/**
 * Changed files across the repository against `commits`, relative to `repositoryRoot`: those of the
 * working tree with untracked ones, or only those committed up to `HEAD`.
 */
export function gitChangedFiles(
  workspaceRoot: string,
  repositoryRoot: string,
  commits: readonly string[],
  env: NodeJS.ProcessEnv,
  upTo: "working tree" | "HEAD" = "working tree",
): ChangedFiles | { problem: string } {
  const topRun = git(["rev-parse", "--show-toplevel"], workspaceRoot, env);
  if ("problem" in topRun) return topRun;
  const top = topRun.stdout.replace(/\n$/, "");
  const files = new Set<string>();
  const added = new Set<string>();
  const noQuote = ["-c", "core.quotePath=false"];
  for (const commit of commits) {
    const diff = git(
      [
        ...noQuote,
        "diff",
        "--raw",
        "--no-renames",
        "--no-relative",
        "-z",
        commit,
        ...(upTo === "HEAD" ? ["HEAD"] : []),
      ],
      top,
      env,
    );
    if ("problem" in diff) return diff;
    const entries = parseRawDiff(diff.stdout);
    if ("problem" in entries) return entries;
    const submodule = entries.find((entry) => entry.submodule);
    if (submodule !== undefined) {
      return {
        problem: `the submodule ${submodule.path} changed against the collection ${commit}, and git does not name the files that changed inside it`,
      };
    }
    for (const entry of entries) {
      files.add(entry.path);
      if (entry.added) added.add(entry.path);
    }
  }
  if (upTo === "working tree") {
    const others = git([...noQuote, "ls-files", "--others", "--exclude-standard", "-z"], top, env);
    if ("problem" in others) return others;
    for (const path of others.stdout.split("\0").filter(Boolean)) {
      files.add(path);
      added.add(path);
    }
  }
  return {
    top,
    fromTop: [...files].sort(),
    added: [...added].sort(),
    files: [...files].map((path) => toRepositoryPath(top, repositoryRoot, path)).sort(),
  };
}

export function toRepositoryPath(top: string, repositoryRoot: string, path: string): string {
  return relative(repositoryRoot, posix.join(top.split(sep).join("/"), path))
    .split(sep)
    .join("/");
}

/** Parses `git diff --raw -z` entries; mode `160000` marks a submodule. */
export function parseRawDiff(
  output: string,
): { path: string; submodule: boolean; added: boolean }[] | { problem: string } {
  const parts = output.split("\0");
  const entries: { path: string; submodule: boolean; added: boolean }[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const head = parts[index];
    if (head === "") continue;
    const match = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])\d*$/.exec(head);
    const path = parts[index + 1];
    if (match === null || path === undefined || path === "") {
      return {
        problem: `git diff --raw printed a line that @convesoft/nx-rust does not read: ${JSON.stringify(head)}`,
      };
    }
    entries.push({
      path,
      submodule: match[1] === "160000" || match[2] === "160000",
      added: match[3] === "A",
    });
    index += 1;
  }
  return entries;
}

export function gitIgnored(
  top: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] | { problem: string } {
  if (paths.length === 0) return [];
  // Exit 1 means none of the paths is ignored.
  const run = git(["check-ignore", "-z", "--stdin"], top, env, `${paths.join("\0")}\0`, 1);
  if ("problem" in run) return run;
  return run.status === 1 ? [] : run.stdout.split("\0").filter(Boolean);
}

function git(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string,
  okStatus?: number,
): { stdout: string; status: number | null } | { problem: string } {
  const run = spawnSync("git", args, {
    cwd,
    env,
    ...(input === undefined ? {} : { input }),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.error !== undefined)
    return { problem: `git could not be started (${run.error.message})` };
  if (run.status !== 0 && run.status !== okStatus) {
    const cmd =
      okStatus !== undefined
        ? `git ${args[0]}`
        : `\`git ${args.filter((arg) => arg !== "-c" && !arg.startsWith("core.")).join(" ")}\``;
    return { problem: `${cmd} exited with status ${run.status} (${stderrTail(run.stderr)})` };
  }
  return { stdout: run.stdout, status: run.status };
}

export interface WideningMember {
  name: string;
  folder: string;
  procMacro: boolean;
  buildScript: string[];
  hasBinary: boolean;
  dependsOn: string[];
  /** Normal and dev path dependencies, whose crate roots cargo-affected files under the tests. */
  linksInTests: string[];
}

export interface WideningCrate {
  name: string;
  optedOut: boolean;
}

export interface WideningContext {
  workspaceFolder: string;
  /** What the report and the baseline put before a path of the workspace (`CoveragePaths`). */
  storedPrefix: string;
  members: readonly WideningMember[];
  crates: readonly WideningCrate[];
  owners(path: string): readonly string[] | undefined;
  holdsFileBelow(crate: string, folder: string): boolean;
  /** Crates whose started binaries the baseline's coverage follows. */
  coveredExecutables: ReadonlySet<string>;
  declared(path: string): boolean;
}

export type CrateSelection =
  | { kind: "all"; reasons: string[] }
  | { kind: "some"; tests: Map<string, Set<string>>; integration?: string };

export type GroupSelectionResult =
  | { kind: "full"; reason: string }
  | { kind: "selection"; crates: Map<string, CrateSelection> };

/**
 * Widens cargo-affected's selection where coverage cannot see a changed file's full effect
 * (`ADR-AFFECTED-TESTS-WIDENING`): non-narrowable files widen owning crates to all tests,
 * unplaceable files force the full suite, inputs of binary-producing crates widen their own
 * integration tests and dependent crates' full suites unless the baseline's coverage follows the
 * started binary and narrows the file, and `affectedTests: false` crates run all.
 */
// @mara implements REQ-SELECTION-SAFETY
// @mara implements ADR-AFFECTED-TESTS-WIDENING
export function widenSelection(
  report: AffectedReport,
  changed: readonly string[],
  context: WideningContext,
): GroupSelectionResult {
  const crates = new Map<string, CrateSelection>();
  const groupNames = new Set(context.crates.map((crate) => crate.name));
  const memberByName = new Map(context.members.map((member) => [member.name, member]));
  const whole = (name: string, reason: string) => {
    const current = crates.get(name);
    if (current?.kind === "all") {
      if (!current.reasons.includes(reason)) current.reasons.push(reason);
    } else {
      crates.set(name, { kind: "all", reasons: [reason] });
    }
  };
  const some = (name: string) => {
    const cur = crates.get(name) ?? {
      kind: "some" as const,
      tests: new Map<string, Set<string>>(),
    };
    crates.set(name, cur);
    return cur;
  };
  const integration = (name: string, reason: string) => {
    const current = some(name);
    if (current.kind === "some" && current.integration === undefined) current.integration = reason;
  };
  for (const crate of context.crates) {
    if (crate.optedOut) whole(crate.name, "its option affectedTests is false");
  }
  const reported = new Map(report.changedFiles.map((file) => [file.path, file]));
  const members = [...context.members].sort((a, b) => b.folder.length - a.folder.length);
  const binaries = context.members.filter((member) => member.hasBinary);
  for (const path of changed) {
    const owners = context.owners(path);
    if (owners === undefined) {
      return {
        kind: "full",
        reason: `@convesoft/nx-rust cannot tell which crates' test inputs hold the changed file ${path}`,
      };
    }
    const why = narrowsWhy(path, reported, members, context);
    if (why !== undefined) {
      for (const owner of owners) {
        if (groupNames.has(owner)) whole(owner, `${path} changed, ${why}`);
      }
    }
    // Programs that tests can spawn (`ADR-AFFECTED-TESTS-WIDENING`).
    for (const binary of binaries) {
      if (!owners.includes(binary.name)) continue;
      const covered = why === undefined && context.coveredExecutables.has(binary.name);
      if (groupNames.has(binary.name) && !covered) {
        integration(
          binary.name,
          `${path} changed, which is an input of ${binary.name}, whose integration tests can start its binary`,
        );
      }
      for (const crate of context.crates) {
        if (crate.name === binary.name) continue;
        // A started binary files only its own crate root under the test. The roots of its libraries
        // come from the test crate's dependencies, so without that link an edit there is unseen.
        if (covered && linkedInTests(crate.name, memberByName).has(binary.name)) continue;
        if (
          memberByName.get(crate.name)?.dependsOn.includes(binary.name) === true ||
          context.holdsFileBelow(crate.name, binary.folder)
        ) {
          whole(
            crate.name,
            `${path} changed, which is an input of ${binary.name}, whose binary its tests can start`,
          );
        }
      }
    }
  }
  for (const test of report.selected) {
    const name = packageOf(test.binary);
    if (!groupNames.has(name)) continue;
    const current = some(name);
    if (current.kind === "some") {
      const tests = current.tests.get(test.binary) ?? new Set<string>();
      tests.add(test.name);
      current.tests.set(test.binary, tests);
    }
  }
  return { kind: "selection", crates };
}

export function firstReasons(reasons: readonly string[]): string {
  return `${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? `; and ${reasons.length - 3} more` : ""}`;
}

/** The crate's transitive normal and dev dependencies, as cargo-affected follows them. */
function linkedInTests(
  name: string,
  members: ReadonlyMap<string, WideningMember>,
): ReadonlySet<string> {
  const seen = new Set<string>([name]);
  for (const current of seen) {
    for (const dependency of members.get(current)?.linksInTests ?? []) seen.add(dependency);
  }
  return seen;
}

export function packageOf(binary: string): string {
  const at = binary.indexOf("::");
  return at === -1 ? binary : binary.slice(0, at);
}

// Coverage narrows only tracked `.rs` sources in a non-proc-macro member outside its build script and `fileInputs`.
function narrowsWhy(
  path: string,
  reported: ReadonlyMap<string, ReportedFile>,
  members: readonly WideningMember[],
  context: WideningContext,
): string | undefined {
  if (context.workspaceFolder !== "" && !path.startsWith(`${context.workspaceFolder}/`)) {
    return "which lies outside the workspace folder";
  }
  if (!path.endsWith(".rs")) {
    return "which is no Rust source, and coverage cannot show what reads it";
  }
  const member = members.find((entry) => path.startsWith(`${entry.folder}/`));
  if (member === undefined) return "which lies in the folder of no member";
  if (member.procMacro) {
    return `which is source of the proc-macro crate ${member.name}, whose effect on other crates coverage does not record`;
  }
  if (member.buildScript.some((script) => path === script || path.startsWith(`${script}/`))) {
    return `which is the build script of ${member.name}`;
  }
  if (context.declared(path)) return "which a fileInputs pattern declares";
  const relativePath =
    context.workspaceFolder === "" ? path : path.slice(context.workspaceFolder.length + 1);
  if (reported.get(context.storedPrefix + relativePath)?.trackedByCoverage !== true) {
    return "for which the baseline holds no coverage";
  }
  return undefined;
}

export const maxSelectionBytes = 512 * 1024;

export function filtersetEscape(value: string): string {
  return value.replace(/[\\/),]/g, (character) => `\\${character}`);
}

/** Builds `-E` filterset args (<=64 KiB each), falling back to whole-binary parts above 512 KiB. */
export function selectionFiltersets(crates: ReadonlyMap<string, CrateSelection>): string[] {
  const detailed = filtersetArguments(selectionParts(crates, false));
  const total = detailed.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0);
  const args =
    total > maxSelectionBytes ? filtersetArguments(selectionParts(crates, true)) : detailed;
  return args.flatMap((arg) => ["-E", arg]);
}

function selectionParts(
  crates: ReadonlyMap<string, CrateSelection>,
  wholeBinaries: boolean,
): { pkg: string; part: string }[] {
  const parts: { pkg: string; part: string }[] = [];
  const budget = maxFiltersetBytes / 2;
  for (const [name, selection] of [...crates].sort(([a], [b]) => compareText(a, b))) {
    const pkg = `package(=${filtersetEscape(name)})`;
    if (selection.kind === "all") {
      parts.push({ pkg, part: pkg });
      continue;
    }
    if (selection.integration !== undefined) parts.push({ pkg, part: `${pkg} & kind(test)` });
    for (const [binary, tests] of [...selection.tests].sort(([a], [b]) => compareText(a, b))) {
      const id = `binary_id(=${filtersetEscape(binary)})`;
      if (wholeBinaries) {
        parts.push({ pkg, part: id });
        continue;
      }
      let current: string[] = [];
      let size = 0;
      const emit = () => {
        if (current.length > 0) parts.push({ pkg, part: `${id} & (${current.join(" | ")})` });
        current = [];
        size = 0;
      };
      for (const test of [...tests].sort()) {
        const term = `test(=${filtersetEscape(test)})`;
        if (current.length > 0 && size + term.length + 3 > budget) emit();
        current.push(term);
        size += term.length + 3;
      }
      emit();
    }
  }
  return parts;
}

function filtersetArguments(parts: readonly { pkg: string; part: string }[]): string[] {
  const args: string[] = [];
  let packages: string[] = [];
  let terms: string[] = [];
  let packageBytes = 0;
  let termBytes = 0;
  const flush = () => {
    if (terms.length > 0) {
      args.push(`(${packages.join(" | ")}) & (${terms.map((term) => `(${term})`).join(" | ")})`);
    }
    packages = [];
    terms = [];
    packageBytes = 0;
    termBytes = 0;
  };
  for (const { pkg, part } of parts) {
    const pkgBytes = Buffer.byteLength(pkg) + 3;
    const partBytes = Buffer.byteLength(part) + 5;
    const adds = !packages.includes(pkg);
    if (
      terms.length > 0 &&
      packageBytes + (adds ? pkgBytes : 0) + termBytes + partBytes + 8 > maxFiltersetBytes
    ) {
      flush();
    }
    if (!packages.includes(pkg)) {
      packages.push(pkg);
      packageBytes += pkgBytes;
    }
    terms.push(part);
    termBytes += partBytes;
  }
  flush();
  return args;
}
