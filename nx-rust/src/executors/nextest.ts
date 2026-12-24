import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errorCode, isRecord, messageOf } from "../common";
import {
  type CrateOutcome,
  failEvery,
  type OutputCrate,
  type OutputScope,
  type OutsideMembers,
  outsideMembers,
  plainLine,
  quotedList,
  splitLines,
} from "./cargo-output";
import { buildFailure } from "./denied-warnings";
import { attributeText, failStopped } from "./test-steps";

// Nextest exit codes: 0 = all passed, 100 = test failed or run ended early, 101 = build failed, 105 = setup script failed.
export type NextestEnd =
  | { kind: "succeeded" }
  | { kind: "tests-failed" }
  | { kind: "build-failed" }
  | { kind: "setup-failed" }
  | { kind: "unexplained"; reason: string };

export const testRunFailedStatus = 100;
export const buildFailedStatus = 101;
export const setupScriptFailedStatus = 105;

const knownEnds: Partial<Record<number, Exclude<NextestEnd["kind"], "unexplained">>> = {
  0: "succeeded",
  [testRunFailedStatus]: "tests-failed",
  [buildFailedStatus]: "build-failed",
  [setupScriptFailedStatus]: "setup-failed",
};

const otherStatuses: Readonly<Record<number, string>> = {
  4: "which nextest gives where no test is to run",
  92: "which nextest gives where its version does not meet the repository's nextest-version requirement",
  96: "which nextest gives where it cannot set up the run, as for a configuration that it cannot read",
  104: "which nextest gives where it cannot list the tests of a test binary, as where the binary cannot be loaded",
};

export function nextestEnd(
  code: number | null,
  signal: string | null,
  failure?: string,
): NextestEnd {
  if (failure !== undefined) return { kind: "unexplained", reason: failure };
  if (signal !== null) {
    return { kind: "unexplained", reason: `cargo nextest run was stopped by ${signal}` };
  }
  const kind = code === null ? undefined : knownEnds[code];
  if (kind !== undefined) return { kind };
  return {
    kind: "unexplained",
    reason: `cargo nextest run exited with status ${code}, ${otherStatuses[code ?? -1] ?? `which is none of success, a failed test or a run that ended early (${testRunFailedStatus}), a failed build (${buildFailedStatus}) and a failed setup script (${setupScriptFailedStatus})`}`,
  };
}

export interface NextestToolConfiguration {
  folder: string;
  file: string;
  report: string;
}

// Writes a temporary tool config setting only `profile.default.junit.path`; repo config keeps precedence.
// @mara implements REQ-TEST-RUNNER
export function writeToolConfiguration(): NextestToolConfiguration {
  const folder = mkdtempSync(join(tmpdir(), "nx-rust-nextest-"));
  const file = join(folder, "nextest.toml");
  const report = join(folder, "junit.xml");
  writeFileSync(
    file,
    [
      "# Written by @convesoft/nx-rust for one cargo nextest run, which reads its results from this report.",
      "[profile.default.junit]",
      `path = ${JSON.stringify(report)}`,
      "",
    ].join("\n"),
  );
  return { folder, file, report };
}

export function removeToolConfiguration(configuration: NextestToolConfiguration): void {
  rmSync(configuration.folder, { recursive: true, force: true });
}

export interface JunitCase {
  binary: string;
  name: string;
  failed: boolean;
  skipped: boolean;
}

export type JunitReport =
  | { cases: JunitCase[] }
  | { missing: string }
  | { unreadable: string; file: string };

export function readJunitReport(file: string): JunitReport {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return errorCode(error) === "ENOENT"
      ? { missing: file }
      : { unreadable: messageOf(error), file };
  }
  const cases = parseJunit(text);
  return typeof cases === "string" ? { unreadable: cases, file } : { cases };
}

const xmlSkipped = [
  ["<?", "?>"],
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<!", ">"],
] as const;

const xmlEntities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

interface JunitSuite {
  name: string;
  attributes: Record<string, string>;
  /** The suite's element, as nextest wrote it. */
  text: string;
}

interface JunitDocument {
  attributes: Record<string, string>;
  suites: JunitSuite[];
  cases: JunitCase[];
}

export function parseJunit(text: string): JunitCase[] | string {
  const document = parseJunitDocument(text);
  return typeof document === "string" ? document : document.cases;
}

// Strictly validates element nesting so truncated or unexpected XML is never misread as passing.
// Only `<failure>` and `<error>` mark failure; `<flakyFailure>` / `<rerunFailure>` do not.
function parseJunitDocument(text: string): JunitDocument | string {
  const cases: JunitCase[] = [];
  const suites: JunitSuite[] = [];
  let rootAttributes: Record<string, string> = {};
  const stack: { name: string; attributes: Record<string, string>; at: number }[] = [];
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
  let current: JunitCase | undefined;
  for (let at = text.indexOf("<"); at !== -1;) {
    const skip = xmlSkipped.find(([open]) => text.startsWith(open, at));
    if (skip !== undefined) {
      const end = text.indexOf(skip[1], at + skip[0].length);
      if (end === -1) return "it ends inside a declaration, a comment or a CDATA section";
      at = text.indexOf("<", end + skip[1].length);
      continue;
    }
    tag.lastIndex = at;
    const match = tag.exec(text);
    if (match === null) return `it holds markup that is no element at character ${at}`;
    const [, closing, name, attributeText, selfClosing] = match;
    if (closing === "/") {
      const open = stack.pop();
      if (open === undefined || open.name !== name) {
        return `the element ${name} closes where ${open === undefined ? "none" : open.name} is open`;
      }
      if (name === "testcase") current = undefined;
      if (name === "testsuite") {
        suites.push({
          name: open.attributes.name,
          attributes: open.attributes,
          text: text.slice(open.at, tag.lastIndex),
        });
      }
    } else {
      const attributes = parseAttributes(attributeText);
      const parent = stack.at(-1)?.name;
      if (name === "testsuites" && parent !== undefined)
        return "testsuites is not the root element";
      if (name === "testsuites") rootAttributes = attributes;
      if (name === "testsuite") {
        if (parent !== "testsuites" && parent !== undefined)
          return `a testsuite lies inside ${parent}`;
        if (attributes.name === undefined) return "a testsuite has no name";
        if (selfClosing === "/") {
          suites.push({ name: attributes.name, attributes, text: text.slice(at, tag.lastIndex) });
        }
      } else if (name === "testcase") {
        if (parent !== "testsuite") return `a testcase lies inside ${parent ?? "no testsuite"}`;
        const suite = stack.at(-1)?.attributes.name as string;
        if (attributes.name === undefined) return `a testcase of ${suite} has no name`;
        current = { binary: suite, name: attributes.name, failed: false, skipped: false };
        cases.push(current);
      } else if ((name === "failure" || name === "error") && parent === "testcase") {
        if (current === undefined) return "a failure lies outside a testcase";
        current.failed = true;
      } else if (name === "skipped" && parent === "testcase" && current !== undefined) {
        current.skipped = true;
      }
      if (selfClosing !== "/") stack.push({ name, attributes, at });
      else if (name === "testcase") current = undefined;
    }
    at = text.indexOf("<", tag.lastIndex);
  }
  if (stack.length > 0) return `it ends while ${stack.map((e) => e.name).join(" > ")} is open`;
  if (suites.length === 0 && cases.length === 0 && !/<testsuites\b/.test(text)) {
    return "it holds no testsuites element";
  }
  return { attributes: rootAttributes, suites, cases };
}

const junitCounts = ["tests", "skipped", "failures", "errors"] as const;

// Keeps the suites of `crate`'s test binaries, and those of setup scripts, which ran for every crate of the run.
function crateJunit(document: JunitDocument, crate: string): string {
  const suites = document.suites.filter((suite) => {
    const kind = suiteKind(suite.name);
    return kind.kind === "setup-script" || (kind.kind === "binary" && kind.package === crate);
  });
  // `time` is that of the whole run; the run's `uuid` and `timestamp` still tell which run it was.
  const { time: _, ...attributes } = document.attributes;
  for (const count of junitCounts) {
    attributes[count] = String(
      suites.reduce((sum, suite) => sum + Number(suite.attributes[count] ?? 0), 0),
    );
  }
  const written = Object.entries(attributes).map(([name, value]) => ` ${name}="${xmlText(value)}"`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${written.join("")}>`,
    ...suites.map((suite) => `    ${suite.text}`),
    "</testsuites>",
    "",
  ].join("\n");
}

function xmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface CrateReport {
  crate?: string;
  junitReport?: string;
}

/** Removes the reports of earlier runs, and gives each crate's problem, if any, by index. */
export function removeCrateReports(crates: readonly CrateReport[]): (string | undefined)[] {
  return crates.map(({ junitReport }) => {
    if (junitReport === undefined) return undefined;
    try {
      rmSync(junitReport, { force: true });
      return undefined;
    } catch (error) {
      return `could not remove the report ${junitReport} of an earlier run: ${messageOf(error)}`;
    }
  });
}

// Splits a run's report into one per crate, so that a file never depends on which crates shared the run.
// nextest writes no report to `report` where the build failed or the repository sets its own `junit.path`.
// @mara implements REQ-TEST-REPORTS
export function keepCrateReports(
  report: string,
  crates: readonly CrateReport[],
): (string | undefined)[] {
  let document: JunitDocument | string;
  try {
    document = parseJunitDocument(readFileSync(report, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return crates.map(() => undefined);
    document = messageOf(error);
  }
  return writeCrateReports(document, crates);
}

// Where no test of a run is selected, so that nextest does not run. Nx leaves an older file in place when it
// restores a result without one, so the result needs a report of its own.
export function keepEmptyReports(crates: readonly CrateReport[]): (string | undefined)[] {
  return writeCrateReports({ attributes: { name: "nextest-run" }, suites: [], cases: [] }, crates);
}

function writeCrateReports(
  document: JunitDocument | string,
  crates: readonly CrateReport[],
): (string | undefined)[] {
  return crates.map(({ crate, junitReport }) => {
    if (crate === undefined || junitReport === undefined) return undefined;
    if (typeof document === "string") {
      return `could not read the report that nextest wrote: ${document}`;
    }
    try {
      mkdirSync(dirname(junitReport), { recursive: true });
      writeFileSync(junitReport, crateJunit(document, crate));
      return undefined;
    } catch (error) {
      return `could not write the report ${junitReport}: ${messageOf(error)}`;
    }
  });
}

// @mara implements REQ-DIAGNOSTICS
export function junitReportFailure(task: string, problem: string): string {
  return `${task}: @convesoft/nx-rust keeps the JUnit report of each crate that nextest tests, and ${problem}. The task fails, so that Nx stores no result without its report. Check that the folder can be written to and has space, and run the task again.`;
}

function parseAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of text.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[match[1]] = (match[2] ?? match[3] ?? "").replace(
      /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
      (_, entity: string) =>
        xmlEntities[entity] ??
        String.fromCodePoint(
          entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10),
        ),
    );
  }
  return attributes;
}

export function binaryPackage(binary: string): string {
  const at = binary.indexOf("::");
  return at === -1 ? binary : binary.slice(0, at);
}

export type SuiteKind =
  | { kind: "binary"; binary: string; package: string }
  | { kind: "setup-script"; script: string }
  | { kind: "unknown"; name: string };

export function suiteKind(name: string): SuiteKind {
  const bare = name.replace(/@stress-\d+$/, "");
  const script = /^@setup-script:(.+)$/.exec(bare);
  if (script !== null) return { kind: "setup-script", script: script[1] };
  if (bare === "" || bare.includes("@")) return { kind: "unknown", name };
  return { kind: "binary", binary: bare, package: binaryPackage(bare) };
}

export interface ListedTest {
  package: string;
  binary: string;
  name: string;
}

export type ListedTests = { tests: ListedTest[] } | { unreadable: string };

export function parseNextestList(stdout: string): ListedTests {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch (error) {
    return { unreadable: `its output is no JSON: ${messageOf(error)}` };
  }
  const suites = isRecord(data) ? data["rust-suites"] : undefined;
  if (!isRecord(suites)) return { unreadable: "its output holds no rust-suites" };
  const tests: ListedTest[] = [];
  for (const [binary, entry] of Object.entries(suites)) {
    const pkg = isRecord(entry) ? entry["package-name"] : undefined;
    const testcases = isRecord(entry) ? entry.testcases : undefined;
    if (typeof pkg !== "string" || !isRecord(testcases)) {
      return { unreadable: `its suite ${binary} has no package-name or no testcases` };
    }
    for (const [name, test] of Object.entries(testcases)) {
      const filterMatch = isRecord(test) ? test["filter-match"] : undefined;
      const status = isRecord(filterMatch) ? filterMatch.status : undefined;
      if (status !== "matches" && status !== "mismatch") {
        return { unreadable: `the test ${binary} ${name} has no filter-match that it knows` };
      }
      if (status === "matches") tests.push({ package: pkg, binary, name });
    }
  }
  return { tests };
}

export function readNextestStep(
  output: string,
  end: NextestEnd,
  crates: readonly OutputCrate[],
  scope: OutputScope | undefined,
  report: JunitReport,
  listed?: ListedTests,
  selection = false,
  setting: () => string | undefined = () => undefined,
): CrateOutcome[] {
  const lines = splitLines(output);
  const failure = end.kind === "build-failed" ? buildFailure(lines, setting) : undefined;
  const outside = outsideMembers(crates, scope);
  const texts = attributeNextest(lines, crates, outside, failure?.stopped !== undefined).map((p) =>
    p.join("\n"),
  );
  const abort = (why: string) => failEvery(crates, texts, why);
  const failAll = (message: (crate: OutputCrate) => string): CrateOutcome[] =>
    crates.map((crate, index) => ({
      passed: false,
      output: texts[index],
      message: message(crate),
    }));
  if (end.kind === "unexplained") return abort(end.reason);
  if (failure !== undefined) {
    return failStopped(
      crates,
      texts,
      failure,
      scope === undefined ? undefined : outside.names,
      "cargo nextest run",
    );
  }
  const names = new Set(crates.map((crate) => crate.name));
  const unknown = new Set<string>();
  const strangers = new Set<string>();
  const failedScripts = new Set<string>();
  const tests: (JunitCase & { package: string })[] = [];
  for (const test of "cases" in report ? report.cases : []) {
    const kind = suiteKind(test.binary);
    if (kind.kind === "unknown") unknown.add(kind.name);
    else if (kind.kind === "setup-script") {
      if (test.failed) failedScripts.add(kind.script);
    } else if (!names.has(kind.package)) strangers.add(kind.package);
    else tests.push({ ...test, binary: kind.binary, package: kind.package });
  }
  if (unknown.size > 0) {
    return abort(
      `nextest's JUnit report holds the ${unknown.size === 1 ? "suite" : "suites"} ${quotedList([...unknown])}, which @convesoft/nx-rust does not recognise as a test binary or a setup script`,
    );
  }
  if (strangers.size > 0) {
    return abort(
      `nextest's JUnit report holds tests of ${quotedList([...strangers])}, which ${strangers.size === 1 ? "is" : "are"} no crate of this run, while the command let only the tests of its crates run`,
    );
  }
  if (failedScripts.size > 0 || end.kind === "setup-failed") {
    return failAll((crate) =>
      failedScripts.size > 0
        ? `${crate.task}: the setup ${failedScripts.size === 1 ? "script" : "scripts"} ${quotedList([...failedScripts])} of the repository's nextest configuration failed, so nextest did not run every test of this run, and every task of the group fails. nextest's output above shows the script's.`
        : `${crate.task}: nextest exited with status ${setupScriptFailedStatus}, which it gives where a setup script failed, so it did not run every test of this run, and every task of the group fails.`,
    );
  }
  if (end.kind === "succeeded") {
    if (tests.some((test) => test.failed)) {
      return abort(
        "cargo nextest run exited with status 0, while its JUnit report holds a failed test",
      );
    }
    return crates.map((crate, index) => ({
      passed: true,
      output: texts[index],
      message: countLine(crate, report, tests, selection),
    }));
  }
  // Exit 100: test failure or early termination (global timeout, signal, interrupt).
  if ("missing" in report) {
    return failAll(
      (crate) =>
        `${crate.task}: nextest exited with status ${testRunFailedStatus}, which it gives where a test failed or the run ended early, and wrote no JUnit report to ${report.missing}, the file that @convesoft/nx-rust's tool configuration names. nextest writes the report elsewhere where the repository's nextest profile sets its own junit.path, which takes precedence over a tool configuration. Without the report, @convesoft/nx-rust cannot tell which crate's test failed, so every task of this cargo nextest run fails. Remove junit.path from the profile that the run uses in .config/nextest.toml (the default profile, or the one that NEXTEST_PROFILE chooses), or run the task with --batch=false, where its crate's tests run alone.`,
    );
  }
  if ("unreadable" in report) {
    return abort(
      `nextest exited with status ${testRunFailedStatus}, which it gives where a test failed or the run ended early, and its JUnit report ${report.file} cannot be read: ${report.unreadable}`,
    );
  }
  return crates.map((crate, index) => {
    const out = texts[index];
    const count = countLine(crate, report, tests, selection);
    const own = tests.filter((test) => test.package === crate.name);
    const failed = own.filter((test) => test.failed);
    if (failed.length > 0) {
      return {
        passed: false,
        output: out,
        message: `${count}\n${crate.task}: ${failed.length === 1 ? "a test" : `${failed.length} tests`} of ${crate.name} failed: ${failed.map((t) => `${t.binary} ${t.name}`).join(", ")}.`,
      };
    }
    if (listed === undefined || "unreadable" in listed) {
      return {
        passed: false,
        output: out,
        message: `${crate.task}: nextest exited with status ${testRunFailedStatus}, which it gives where a test failed or the run ended early, and @convesoft/nx-rust could not learn from cargo nextest list which tests of ${crate.name} the run was to run${listed === undefined || !("unreadable" in listed) ? "" : `: ${listed.unreadable}`}. It cannot show that every test of ${crate.name} ran, so the task fails.`,
      };
    }
    const ran = new Set(own.filter((t) => !t.skipped).map((t) => `${t.binary}\0${t.name}`));
    const expected = listed.tests.filter((test) => test.package === crate.name);
    const missing = expected.filter((t) => !ran.has(`${t.binary}\0${t.name}`));
    if (missing.length === 0) return { passed: true, output: out, message: count };
    const sample = missing
      .slice(0, 3)
      .map((t) => `${t.binary} ${t.name}`)
      .join(", ");
    return {
      passed: false,
      output: out,
      message: `${count}\n${crate.task}: the run was not complete: nextest did not run ${missing.length} of the ${expected.length} ${expected.length === 1 ? "test" : "tests"} of ${crate.name} that it was to run, such as ${sample}. nextest ends a run early on a global timeout, a signal or an interrupt, and its output above says why. Tests that did not run cannot show that ${crate.name} passes, so the task fails.`,
    };
  });
}

function countLine(
  crate: OutputCrate,
  report: JunitReport,
  tests: readonly (JunitCase & { package: string })[],
  selection: boolean,
): string {
  if (!("cases" in report)) {
    return `${crate.task}: nextest wrote no JUnit report to the file that @convesoft/nx-rust's tool configuration names, as where the repository's nextest profile sets its own junit.path, so the number of tests that ran for ${crate.name} is not shown. nextest exited with status 0: every test that the run was to run passed.`;
  }
  const count = tests.filter((test) => test.package === crate.name && !test.skipped).length;
  return count === 0
    ? selection
      ? `${crate.task}: nextest ran no test of ${crate.name}: none of its tests was selected, or the repository's nextest configuration skips those that were.`
      : `${crate.task}: nextest ran no test of ${crate.name}: the crate has none, or the repository's nextest configuration skips them.`
    : `${crate.task}: nextest ran ${count} ${count === 1 ? "test" : "tests"} of ${crate.name}, as its JUnit report shows.`;
}

// Nextest status lines: uppercase status (`PASS`, `FAIL`, `TRY 2 FAIL`, `SLOW`), bracketed duration, optional `(i/n)`, binary ID, test name.
const statusLine =
  /^\s*[A-Z][A-Z0-9]*(?: [A-Z0-9]+)*\s+\[[^\]]*\]\s+(?:\(\s*\d+\/\d+\)\s+)?(\S+)\s+\S/;
const runHeader = /^\s*(?:Starting|Summary|Cancell?ing|Nextest run|Interrupted|Aborting)\b/;

function attributeNextest(
  lines: readonly string[],
  crates: readonly OutputCrate[],
  outside: OutsideMembers,
  warningsDenied: boolean,
): string[][] {
  const start = lines.findIndex((line) => /^\s*Starting \d+ tests? across /.test(plainLine(line)));
  const parts = attributeText(
    start === -1 ? lines : lines.slice(0, start),
    crates,
    outside,
    warningsDenied,
  );
  if (start === -1) return parts;
  const every = crates.map((_, index) => index);
  let target = every;
  for (const line of lines.slice(start)) {
    const plain = plainLine(line);
    const status = statusLine.exec(plain);
    if (status !== null) {
      const index = crates.findIndex((crate) => crate.name === binaryPackage(status[1]));
      target = index === -1 ? every : [index];
    } else if ((plain.trim() !== "" && !/^\s/.test(plain)) || runHeader.test(plain)) {
      target = every;
    }
    target.forEach((index) => parts[index].push(line));
  }
  return parts;
}
