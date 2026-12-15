import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { formatList } from "../common";
import {
  type CargoMessage,
  type CommandEnd,
  compileFailure,
  type CrateOutcome,
  diagnosticLine,
  failEvery,
  locationPattern,
  type OutputCrate,
  type OutputScope,
  type OutsideMembers,
  outsideMembers,
  parseJsonStep,
  passEvery,
  plainLine,
  quotedList,
  splitLines,
  startsBlock,
  statusLinePattern,
  targetClass,
  warningSummaryPattern,
} from "./cargo-output";
import {
  buildFailure,
  describeStoppedByWarnings,
  describeWarnedPackages,
  fixOfStoppedByWarnings,
} from "./denied-warnings";
import type { RecordEntry } from "./test-runner";

export { splitLines } from "./cargo-output";

export type RunnerRecords = { records: RunnerRecord[] } | { unreadable: string };

export interface RunnerRecord {
  file: string;
  start?: { package: string; program: string };
  after: RecordEntry[];
  malformed?: string;
}

export interface RunnerSetup {
  command: readonly string[];
  packages: string;
}

const executableStem = (file: string) =>
  (file.split(/[\\/]/).at(-1) ?? "").replace(/\.exe$/, "").replace(/-[0-9a-f]{16}$/, "");
const joinParts = (parts: readonly string[][]) => parts.map((part) => part.join("\n"));

// Splits text output into diagnostic/status blocks and attributes each to its owning crate,
// dropping non-error blocks belonging solely to outside members. When warnings are denied,
// every warning goes to every crate since any warning fails the whole step.
export function attributeText(
  lines: readonly string[],
  crates: readonly OutputCrate[],
  outside: OutsideMembers,
  warningsDenied = false,
): string[][] {
  const parts = crates.map(() => [] as string[]);
  const blocks: string[][] = [];
  for (const line of lines) {
    if (blocks.length === 0 || startsBlock(line)) blocks.push([line]);
    else blocks[blocks.length - 1].push(line);
  }
  const folders = crates.map((crate) =>
    crate.package === undefined ? undefined : resolve(crate.package.manifest_path, ".."),
  );
  for (const block of blocks) {
    const [header] = block;
    const plain = diagnosticLine(header);
    if (warningsDenied && plain.startsWith("warning")) {
      parts.forEach((part) => part.push(...block));
      continue;
    }
    const status = statusLinePattern.exec(plain);
    const named = compileFailure(plain) ?? warningSummaryPattern.exec(plain)?.[1];
    const location = block
      .map((line) => locationPattern.exec(plainLine(line))?.[1])
      .find((path) => path !== undefined);
    const member = location === undefined ? undefined : outside.atPath(location);
    const owner = crates.findIndex((crate, index) =>
      status !== null
        ? crate.name === status[1] && folders[index] === resolve(status[2])
        : named !== undefined
          ? crate.name === named
          : member !== undefined && crate.package?.id === member.id,
    );
    if (owner !== -1) {
      parts[owner].push(...block);
      continue;
    }
    const outsideOnly =
      outside.ownsLine(header) || (member !== undefined && outside.ids.has(member.id));
    if (!outsideOnly || plain.startsWith("error")) {
      parts.forEach((part) => part.push(...block));
    }
  }
  return parts;
}

function describeNotCompiled(
  names: readonly string[],
  outsideNames: ReadonlySet<string> | undefined,
): string {
  return formatList(
    names.map((name) =>
      outsideNames?.has(name)
        ? `\`${name}\`, which is outside the selection of this run (under workspace-build, cargo test compiles the tests and libraries of every crate of the workspace)`
        : `\`${name}\``,
    ),
  );
}

export function failStopped(
  crates: readonly OutputCrate[],
  parts: readonly string[],
  { names, stopped }: ReturnType<typeof buildFailure>,
  outsideNames: ReadonlySet<string> | undefined,
  what: "cargo test" | "cargo test --no-run" | "cargo test --doc" | "cargo nextest run",
): CrateOutcome[] {
  const causes: string[] = [];
  const fixes: string[] = [];
  if (names.length > 0) {
    causes.push(`${describeNotCompiled(names, outsideNames)} did not compile`);
    fixes.push("the crate that does not compile");
  }
  if (stopped !== undefined) {
    causes.push(
      describeStoppedByWarnings(stopped, (packages) =>
        describeWarnedPackages(packages, crates, outsideNames),
      ),
    );
    fixes.push(fixOfStoppedByWarnings(stopped));
  }
  const docs = what === "cargo test --doc";
  const selected = what === "cargo test" && outsideNames === undefined;
  const tests = docs ? "doctests" : "tests";
  const group = selected ? "this cargo command" : "this run's group";
  const reason = docs ? "stopped" : "stopped before running any test";
  const skipped = docs ? "" : ` The tests of every crate of ${group} were not run.`;
  return crates.map((crate, index) => {
    const message =
      causes.length > 0
        ? `the ${tests} of ${crate.name} were not run: ${what} ${reason}, because ${causes.join(", and because ")}.${skipped} Fix ${fixes.join(" and ")} and run the tasks again.`
        : docs || selected
          ? `${what} failed before it printed which ${docs ? "doctests" : "test targets"} failed, so its output does not show whether the ${tests} of ${crate.name} passed.`
          : `${what} failed before any test ran, and its output names no crate that did not compile, so it does not show that the tests of ${crate.name} passed.`;
    return { passed: false, output: parts[index] ?? "", message: `${crate.task}: ${message}` };
  });
}

// @mara implements REQ-TEST-RUNNER
// @mara implements REQ-BATCHING
export function readTestsBuildStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  scope: OutputScope,
  setting: () => string | undefined = () => undefined,
): CrateOutcome[] {
  const lines = splitLines(output);
  const failure = end.kind === "failed" ? buildFailure(lines, setting) : undefined;
  const outside = outsideMembers(crates, scope);
  const parts = attributeText(
    lines.filter((line) => !/^\s+Executable /.test(plainLine(line))),
    crates,
    outside,
    failure?.stopped !== undefined,
  );
  // Keep `Executable ...` lines only for crates whose targets could have produced that executable.
  for (const line of lines) {
    const file = /^\s+Executable .*\(([^()]+)\)$/.exec(plainLine(line))?.[1];
    if (file === undefined) continue;
    const stem = executableStem(file);
    crates.forEach((crate, index) => {
      if ((crate.package?.targets ?? []).some((t) => t.name.replace(/-/g, "_") === stem)) {
        parts[index].push(line);
      }
    });
  }
  const texts = joinParts(parts);
  if (end.kind === "unexplained") return failEvery(crates, texts, end.reason);
  return failure === undefined
    ? passEvery(crates, texts)
    : failStopped(crates, texts, failure, outside.names, "cargo test --no-run");
}

type ResolvedRecord = RunnerRecord & { real: string };

const recordEnd = (entry: RunnerRecord) =>
  entry.after.find((item): item is Extract<RecordEntry, { end: unknown }> => "end" in item)?.end;

function recordFailed(entry: RunnerRecord): boolean {
  const last = recordEnd(entry);
  return (
    !entry.after.some((item) => "skip" in item) &&
    (last === undefined || !("status" in last) || last.status !== 0)
  );
}

function executableProblem(
  executable: string,
  own: readonly ResolvedRecord[],
  crateName: string,
): string | undefined {
  if (own.length === 0) return `${executable} has no record, so it never ran through the runner`;
  if (own.length > 1) return `${executable} has ${own.length} records, where it should have one`;
  const [only] = own;
  const recordedPackage = (only.start as { package: string }).package;
  if (recordedPackage !== crateName) {
    return `the record of ${executable} names the package ${JSON.stringify(recordedPackage)}, not ${crateName}`;
  }
  if (only.after.some((item) => "skip" in item)) return `the runner skipped ${executable}`;
  const last = recordEnd(only);
  if (last === undefined) {
    return `the record of ${executable} has no end: the runner started it and was stopped before it ended`;
  }
  if ("signal" in last) return `${executable} was ended by ${last.signal}`;
  if (last.status !== 0) {
    const hint =
      last.status === 101
        ? ", as a test binary does where a test failed"
        : last.status === 127
          ? ", as a program that cannot be loaded or started does"
          : "";
    return `${executable} exited with status ${last.status}${hint}`;
  }
  return undefined;
}

// Reads the `workspace-build` test-binaries step strictly from Cargo's JSON messages, the selecting
// runner's record, and exit status—never trusting human-readable or test-printed lines for verdicts.
// @mara implements ADR-TEST-SELECTING-RUNNER
export function readTestBinariesStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  scope: OutputScope,
  record: RunnerRecords,
  runner: RunnerSetup,
): CrateOutcome[] {
  const { lines: parsedLines, messages, raw: lines } = parseJsonStep(output, true);
  const malformed = parsedLines.find(
    (line): line is { malformed: string } => "malformed" in line,
  )?.malformed;
  const memberIds = new Set(scope.members.map((member) => member.id));
  const executables = messages.filter(
    (m): m is CargoMessage & { executable: string } =>
      m.reason === "compiler-artifact" &&
      typeof m.executable === "string" &&
      m.executable !== "" &&
      m.profile?.test === true,
  );
  const outside = outsideMembers(crates, scope);
  const texts = joinParts(attributeTestBinaries(lines, crates, outside, executables));
  const abort = (why: string) => failEvery(crates, texts, why);
  if (end.kind === "unexplained") return abort(end.reason);
  if (malformed !== undefined) {
    return abort(
      `a line of the test binaries' step that holds a JSON message of cargo is cut short or malformed: ${JSON.stringify(malformed)}`,
    );
  }
  const finished = messages.filter((m) => m.reason === "build-finished");
  if (finished.some((m) => m.success !== true)) {
    return failStopped(crates, texts, buildFailure(lines), outside.names, "cargo test");
  }
  if (finished.length === 0) {
    return abort(
      "cargo's JSON messages of the test binaries' step hold no build-finished, which cargo prints when the build has ended",
    );
  }
  const stranger = executables.find((m) => !memberIds.has(m.package_id ?? ""));
  if (stranger !== undefined) {
    return abort(
      `cargo named the test executable ${stranger.executable} of ${JSON.stringify(stranger.package_id ?? null)}, which is no member of the workspace, while cargo runs the tests of members only`,
    );
  }
  if ("unreadable" in record) {
    return abort(
      `the record of @convesoft/nx-rust's test runner cannot be read: ${record.unreadable}`,
    );
  }
  const broken = record.records.find((e) => e.malformed !== undefined || e.start === undefined);
  if (broken !== undefined) {
    return abort(
      `the record ${broken.file} of @convesoft/nx-rust's test runner is malformed${broken.malformed === undefined ? "" : `: ${JSON.stringify(broken.malformed)}`}`,
    );
  }
  const errors = [
    ...new Set(
      record.records.flatMap((e) =>
        e.after.flatMap((item) => ("error" in item ? [item.error] : [])),
      ),
    ),
  ];
  if (errors.length > 0) {
    return abort(
      `@convesoft/nx-rust's test runner refused to run a test executable: ${errors.join("; ")}`,
    );
  }
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const records: ResolvedRecord[] = record.records.map((entry) => ({
    ...entry,
    real: real((entry.start as { program: string }).program),
  }));
  const outcomes = crates.map((crate, index): CrateOutcome => {
    const expected = [
      ...new Set(
        executables.filter((m) => m.package_id === crate.spec).map((m) => real(m.executable)),
      ),
    ];
    const problems: string[] = [];
    for (const executable of expected) {
      const problem = executableProblem(
        executable,
        records.filter((entry) => entry.real === executable),
        crate.name,
      );
      if (problem !== undefined) problems.push(problem);
    }
    for (const entry of records) {
      if (
        (entry.start as { package: string }).package === crate.name &&
        !expected.includes(entry.real) &&
        recordFailed(entry)
      ) {
        problems.push(
          `the runner ran ${entry.real}, which cargo's messages do not name, and it did not end with status 0`,
        );
      }
    }
    if (problems.length === 0) return { passed: true, output: texts[index] };
    return {
      passed: false,
      output: texts[index],
      message: [
        `${crate.task}: the record of @convesoft/nx-rust's test runner does not show that every test binary of ${crate.name} ran and passed: ${problems.join("; ")}.`,
        ...(record.records.length === 0
          ? [
              `The runner left no record at all. Cargo starts it as ${runner.command.map((word) => JSON.stringify(word)).join(" ")} for each test executable: look at NODE_OPTIONS, whose options apply to the runner as to every Node process, and at what keeps Node from starting.`,
            ]
          : []),
      ].join("\n"),
    };
  });
  if (end.kind === "failed" && outcomes.every((o) => o.passed) && !records.some(recordFailed)) {
    return abort(
      "cargo test exited with status 101, and neither a failed build nor the record of @convesoft/nx-rust's test runner explains why",
    );
  }
  return outcomes;
}

function attributeTestBinaries(
  lines: readonly string[],
  crates: readonly OutputCrate[],
  outside: OutsideMembers,
  executables: readonly (CargoMessage & { executable: string })[],
): string[][] {
  const { body, list, targets } = closingList(lines, "test");
  const firstBlock = body.findIndex((line) => /^\s+Running /.test(plainLine(line)));
  const prelude = (firstBlock === -1 ? body : body.slice(0, firstBlock)).filter(
    (line) => !line.includes('{"reason":'),
  );
  const parts = attributeText(prelude, crates, outside);
  const owners = executables.map((m) => ({
    name: basename(m.executable).replace(/\.exe$/, ""),
    id: m.package_id ?? "",
  }));
  const all = crates.map((_, index) => index);
  let target: number[] | "nobody" = all;
  for (const line of firstBlock === -1 ? [] : body.slice(firstBlock)) {
    const plain = plainLine(line);
    if (/^\s+Running /.test(plain)) {
      const named = owners
        .filter((owner) => plain.includes(owner.name))
        .sort((a, b) => b.name.length - a.name.length)[0];
      if (named === undefined) {
        target = all;
      } else {
        const index = crates.findIndex((crate) => crate.spec === named.id);
        target = index !== -1 ? [index] : outside.ids.has(named.id) ? "nobody" : all;
      }
    }
    if (target !== "nobody") target.forEach((index) => parts[index].push(line));
  }
  const shown = shownList(list, targets, crates);
  parts.forEach((part) => part.push(...shown));
  return parts;
}

function shownList(
  list: readonly string[],
  targets: FailedTargets | undefined,
  crates: readonly OutputCrate[],
): readonly string[] {
  if (targets === undefined || "error" in targets) return list;
  const names = new Set(crates.map((crate) => crate.name));
  return targets.entries.some((entry) => names.has(entry.name)) ? list : [];
}

function resolveListEnd(
  end: CommandEnd,
  crates: readonly OutputCrate[],
  texts: readonly string[],
  targets: FailedTargets | undefined,
  failure: () => ReturnType<typeof buildFailure>,
  outsideNames: ReadonlySet<string> | undefined,
  what: "cargo test" | "cargo test --doc",
): { entries: { name: string; text: string }[] } | CrateOutcome[] {
  if (end.kind === "unexplained") return failEvery(crates, texts, end.reason);
  if (end.kind === "succeeded") return passEvery(crates, texts);
  if (targets === undefined) return failStopped(crates, texts, failure(), outsideNames, what);
  if ("error" in targets) return failEvery(crates, texts, targets.error);
  return targets;
}

// @mara implements REQ-TEST-RUNNER
export function readTestStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  setting: () => string | undefined = () => undefined,
): CrateOutcome[] {
  // Test output is plain text: a test may print anything, including JSON lines.
  const { body, list, targets } = closingList(splitLines(output), "test");
  const parts = crates.map(() => [] as string[]);
  const all = crates.map((_, index) => index);
  let prelude: string[] | undefined;
  let block: string[] = [];
  let candidates: number[] = all;
  const flush = () => {
    const rerun = block
      .map((line) => /to rerun pass `-p (\S+)/.exec(plainLine(line))?.[1])
      .find((name) => name !== undefined);
    const named = rerun === undefined ? -1 : crates.findIndex((crate) => crate.name === rerun);
    (named === -1 ? candidates : [named]).forEach((index) => parts[index].push(...block));
    block = [];
  };
  for (const line of body) {
    const header = testBlockTarget(line);
    if (header !== undefined) {
      prelude ??= block;
      flush();
      const needle = header.replace(/-/g, "_");
      const owners = all.filter((index) =>
        (crates[index].package?.targets ?? []).some((t) => t.name.replace(/-/g, "_") === needle),
      );
      candidates = owners.length === 0 ? all : owners;
    }
    block.push(line);
  }
  flush();
  parts.forEach((part) => part.push(...list));
  const texts = joinParts(parts);
  const resolved = resolveListEnd(
    end,
    crates,
    texts,
    targets,
    () => buildFailure(prelude ?? body, setting),
    undefined,
    "cargo test",
  );
  if (Array.isArray(resolved)) return resolved;
  const unknown = resolved.entries
    .map((entry) => entry.name)
    .filter((name) => !crates.some((crate) => crate.name === name));
  return crates.map((crate, index) => {
    const text = texts[index];
    if (unknown.length > 0) {
      return {
        passed: false,
        output: text,
        message: `${crate.task}: cargo test reported failed test targets of ${quotedList(unknown)}, which is no crate of this cargo command, so its output does not show whether the tests of ${crate.name} passed.`,
      };
    }
    const own = resolved.entries.filter((entry) => entry.name === crate.name);
    return own.length === 0
      ? { passed: true, output: text }
      : {
          passed: false,
          output: text,
          message: `${crate.task}: ${own.length === 1 ? "a test target" : `${own.length} test targets`} of ${crate.name} failed: ${own.map((entry) => entry.text).join(", ")}.`,
        };
  });
}

function testBlockTarget(raw: string): string | undefined {
  const line = plainLine(raw);
  const doc = /^\s+Doc-tests (\S+)$/.exec(line);
  if (doc !== null) return doc[1];
  const running = /^\s+Running .*\(([^()]+)\)$/.exec(line);
  return running === null ? undefined : executableStem(running[1]);
}

// @mara implements REQ-DOCTESTS
export function readDoctestStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  scope: OutputScope,
  setting: () => string | undefined = () => undefined,
): CrateOutcome[] {
  const { body, list, targets } = closingList(
    splitLines(output),
    "doctest",
    scope.members.length === 1 ? scope.members[0].name : undefined,
  );
  const hasLib = (
    pkgTargets: readonly { name: string; kind: string[] }[] | undefined,
    lib: string,
  ) =>
    (pkgTargets ?? []).some(
      (t) => targetClass(t.kind) === "lib" && t.name.replace(/-/g, "_") === lib,
    );
  const outside = outsideMembers(crates, scope);
  const firstBlock = body.findIndex((line) => /^\s+Doc-tests \S+$/.test(plainLine(line)));
  const prelude = firstBlock === -1 ? body : body.slice(0, firstBlock);
  const failure =
    end.kind === "failed" && targets === undefined ? buildFailure(prelude, setting) : undefined;
  const parts = attributeText(prelude, crates, outside, failure?.stopped !== undefined);
  const all = crates.map((_, index) => index);
  let target: number[] = all;
  for (const line of firstBlock === -1 ? [] : body.slice(firstBlock)) {
    const header = /^\s+Doc-tests (\S+)$/.exec(plainLine(line));
    if (header !== null) {
      const library = header[1].replace(/-/g, "_");
      const owners = all.filter((index) => hasLib(crates[index].package?.targets, library));
      target =
        owners.length > 0
          ? owners
          : scope.members.some((m) => outside.ids.has(m.id) && hasLib(m.targets, library))
            ? []
            : all;
    }
    target.forEach((index) => parts[index].push(line));
  }
  const shown = shownList(list, targets, crates);
  parts.forEach((part) => part.push(...shown));
  const texts = joinParts(parts);
  const resolved = resolveListEnd(
    end,
    crates,
    texts,
    targets,
    () => failure as ReturnType<typeof buildFailure>,
    outside.names,
    "cargo test --doc",
  );
  if (Array.isArray(resolved)) return resolved;
  const names = resolved.entries.map((entry) => entry.name);
  const strangers = [
    ...new Set(names.filter((name) => !scope.members.some((m) => m.name === name))),
  ];
  if (strangers.length > 0) {
    return failEvery(
      crates,
      texts,
      `cargo reported failed doctests of ${quotedList(strangers)}, which is no member of the workspace`,
    );
  }
  const beyond = [...new Set(names.filter((name) => outside.names.has(name)))];
  return crates.map((crate, index) => {
    const own = resolved.entries.filter((entry) => entry.name === crate.name);
    const notes =
      beyond.length === 0
        ? []
        : [
            `${crate.task}: warning: the doctests of ${quotedList(beyond)} failed. ${beyond.length === 1 ? "That crate is" : "Those crates are"} outside this run's tasks: under workspace-build, the doctest step runs the doctests of every crate of the workspace, and no task of this run fails for ${beyond.length === 1 ? "it" : "them"}.`,
          ];
    if (own.length === 0) {
      return {
        passed: true,
        output: texts[index],
        ...(notes.length === 0 ? {} : { message: notes.join("\n") }),
      };
    }
    return {
      passed: false,
      output: texts[index],
      message: [
        `${crate.task}: ${own.length === 1 ? "a doctest target" : `${own.length} doctest targets`} of ${crate.name} failed: ${own.map((entry) => entry.text).join(", ")}.`,
        ...notes,
      ].join("\n"),
    };
  });
}

// A test can print a fake list; only the last header and the entire tail after it decide failed targets.
function closingList(lines: readonly string[], kind: "test" | "doctest", onlyMember?: string) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const header = /^error: (\d+) targets? failed:$/.exec(plainLine(lines[i]));
    if (header !== null) {
      const list = lines.slice(i);
      return {
        body: lines.slice(0, i),
        list,
        targets: failedTargets(list, Number(header[1]), kind, onlyMember),
      };
    }
  }
  return { body: lines, list: [], targets: undefined };
}

type FailedTargets = { entries: { name: string; text: string }[] } | { error: string };

function failedTargets(
  list: readonly string[],
  announced: number,
  kind: "test" | "doctest",
  onlyMember: string | undefined,
): FailedTargets {
  if (announced === 0) {
    return { error: `cargo failed but its list of failed ${kind} targets announces no failures` };
  }
  const entries = [];
  for (const raw of list.slice(1)) {
    const line = plainLine(raw);
    if (!line.trim()) continue;
    const match = /^\s+`(?:-p (\S+) )?([^`]+)`$/.exec(line);
    if (!match || (kind === "test" ? !match[1] : match[2] !== "--doc")) {
      return {
        error: `the list of failed ${kind} targets that ends cargo's output is malformed or does not end it: ${JSON.stringify(line)}`,
      };
    }
    const name = match[1] ?? onlyMember;
    if (name === undefined) {
      return {
        error:
          "cargo's list of failed doctest targets holds an entry without a package in a workspace of several members",
      };
    }
    entries.push({ name, text: line.trim() });
  }
  if (entries.length !== announced) {
    return {
      error: `cargo announced ${announced} failed ${kind} ${announced === 1 ? "target" : "targets"} and listed ${entries.length}`,
    };
  }
  return { entries };
}
