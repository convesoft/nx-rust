import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  type CommandEnd,
  compileFailure,
  diagnosticLine,
  type CrateOutcome,
  describeList,
  failEvery,
  type OutputCrate,
  type OutputScope,
  type OutsideMembers,
  outsideMembers,
  plainLine,
  startsBlock,
} from "./cargo-output";
import {
  describeStoppedByWarnings,
  describeWarnedPackages,
  fixOfStoppedByWarnings,
  buildFailure,
} from "./denied-warnings";
import type { RecordEntry } from "./test-runner";

/**
 * What the selecting runner recorded in the test binaries' step: one record per start, or why
 * the record folder could not be read.
 */
export type RunnerRecords = { records: RunnerRecord[] } | { unreadable: string };

/** One start of the selecting runner, from its file in the record folder. */
export interface RunnerRecord {
  /** The file's name, for messages. */
  file: string;
  /** What the runner recorded first: the package and the program. */
  start?: { package: string; program: string };
  /** The entries after the start, in order: a skip, an error or the end. */
  after: RecordEntry[];
  /** A line of the file that is no entry. */
  malformed?: string;
}

/** The selecting runner's command and the list of packages, for messages. */
export interface RunnerSetup {
  /** The command that cargo starts for each test executable, as words. */
  command: readonly string[];
  /** The value of `NX_RUST_TEST_PACKAGES`. */
  packages: string;
}

/**
 * Splits text output into blocks that each start with a line of
 * {@link startsBlock}, the lines before the first being a block of their own,
 * and gives each to the crates it concerns: a block whose first line or a
 * location line (` --> path:line:col`) names a crate of the group goes to that
 * crate; one that concerns only a member outside the group is left out,
 * unless it is an error, which can explain a failure and goes to every
 * crate; every other block goes to every crate. Where `warningsDenied` is
 * set, every warning, as {@link diagnosticLine} reads its first line,
 * goes to every crate before any of these rules, since
 * each fails the whole step and its location need not be in the folder of
 * the crate that cargo compiled it for.
 */
export function attributeText(
  lines: readonly string[],
  crates: readonly OutputCrate[],
  outside: OutsideMembers,
  warningsDenied = false,
): string[][] {
  const parts = crates.map(() => [] as string[]);
  const blocks: string[][] = [];
  for (const line of lines) {
    if (blocks.length === 0 || startsBlock(line)) {
      blocks.push([line]);
    } else {
      blocks[blocks.length - 1].push(line);
    }
  }
  const folders = crates.map((crate) =>
    crate.package === undefined ? undefined : resolve(crate.package.manifest_path, ".."),
  );
  for (const block of blocks) {
    const [header] = block;
    const plain = diagnosticLine(header);
    if (warningsDenied && plain.startsWith("warning")) {
      for (const part of parts) {
        part.push(...block);
      }
      continue;
    }
    const status = /^\s*[A-Z][a-z]+ (\S+) v\S+ \(([^)]+)\)/.exec(plain);
    const named = compileFailure(plain) ?? /^warning: `([^`]+)` \(/.exec(plain)?.[1];
    const location = block
      .map((line) => /^\s*-->\s+(.+?):\d+:\d+$/.exec(plainLine(line))?.[1])
      .find((path) => path !== undefined);
    const member = location === undefined ? undefined : outside.atPath(location);
    const owner = crates.findIndex((crate, index) => {
      if (status !== null) {
        return crate.name === status[1] && folders[index] === resolve(status[2]);
      }
      if (named !== undefined) {
        return crate.name === named;
      }
      return member !== undefined && crate.package?.id === member.id;
    });
    if (owner !== -1) {
      parts[owner].push(...block);
      continue;
    }
    const outsideOnly =
      outside.ownsLine(header) || (member !== undefined && outside.ids.has(member.id));
    if (outsideOnly && !plain.startsWith("error")) {
      continue;
    }
    for (const part of parts) {
      part.push(...block);
    }
  }
  return parts;
}

// The crates that did not compile, as a message names them: each in
// backquotes, and those outside the group marked as such.
function describeNotCompiled(
  names: readonly string[],
  outsideNames: ReadonlySet<string> | undefined,
): string {
  return describeList(
    names.map((name) =>
      outsideNames?.has(name)
        ? `\`${name}\`, which is outside the selection of this run (under workspace-build, cargo test compiles the tests and libraries of every crate of the workspace)`
        : `\`${name}\``,
    ),
  );
}

// The command determines what was skipped and which crates Cargo selected.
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

/**
 * Reads the build step of `test` under `workspace-build`, `cargo test
 * --workspace --no-run`: every
 * crate passes the step where cargo exits with status 0, and every crate
 * fails otherwise, since a compile error stops the step and no test can run;
 * the message names the crates that did not compile, says which of them are
 * outside the selection, and that the tests of the others were not run. Where cargo says
 * that it denies warnings,
 * the message also names the packages with warnings and what denies them,
 * as `setting` names it.
 * Each crate's output holds the compiler's messages about it and those that
 * the output does not attribute to one crate ({@link attributeText}).
 */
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
  // Cargo names each test executable that it built: a crate's output keeps
  // the lines of the executables that its targets could have built.
  for (const line of lines) {
    const file = /^\s+Executable .*\(([^()]+)\)$/.exec(plainLine(line))?.[1];
    if (file === undefined) {
      continue;
    }
    const stem = basename(file)
      .replace(/\.exe$/, "")
      .replace(/-[0-9a-f]{16}$/, "");
    const owners = crates.flatMap((crate, index) =>
      (crate.package?.targets ?? []).some((target) => target.name.replace(/-/g, "_") === stem)
        ? [index]
        : [],
    );
    for (const index of owners) {
      parts[index].push(line);
    }
  }
  const texts = parts.map((part) => part.join("\n"));
  if (end.kind === "unexplained") {
    return failEvery(crates, texts, end.reason);
  }
  return failure === undefined
    ? crates.map((_, index) => ({ passed: true, output: texts[index] }))
    : failStopped(crates, texts, failure, outside.names, "cargo test --no-run");
}

/** One JSON message of cargo, as the test binaries' step reads it. */
interface StepMessage {
  reason?: string;
  package_id?: string;
  executable?: string | null;
  profile?: { test?: boolean };
  success?: unknown;
}

/**
 * Reads the test binaries' step under `workspace-build`, from cargo's JSON messages, the selecting
 * runner's record and cargo's exit status only, never from a line that cargo
 * writes for people or that a test writes.
 *
 * Every `compiler-artifact` message with `executable` and `profile.test`
 * anywhere in the output, where a line holds `{"reason":`, adds an expected
 * test executable of its `package_id`, so that a line that is not cargo's
 * can add an expectation and never remove one. Every crate fails where cargo
 * ended in a way that the reading cannot explain, where such a line is no
 * JSON message, where a `build-finished` message reports a failure or none
 * appears, where a test executable belongs to no member, where the record
 * folder cannot be read or holds an error entry or a malformed line, and
 * where cargo failed while no record explains it. Otherwise a crate passes
 * only where every expected executable of its package has exactly one
 * record, of that program by real path and of its package, ending with the
 * status 0, and no record of its package ends otherwise.
 *
 * Each crate's output holds the output after cargo's `Running` line for one
 * of its executables, which the JSON names, and the lines that the output
 * does not attribute to one crate; the `Running` lines of the executables of
 * other members, which the runner skipped, are left out.
 */
// @mara implements ADR-TEST-SELECTING-RUNNER
export function readTestBinariesStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  scope: OutputScope,
  record: RunnerRecords,
  runner: RunnerSetup,
): CrateOutcome[] {
  const lines = splitLines(output);
  const messages: StepMessage[] = [];
  let malformed: string | undefined;
  for (const line of lines) {
    const at = line.indexOf('{"reason":');
    if (at === -1) {
      continue;
    }
    try {
      messages.push(JSON.parse(line.slice(at)) as StepMessage);
    } catch {
      malformed ??= line;
    }
  }
  const memberIds = new Set(scope.members.map((member) => member.id));
  const executables = messages.filter(
    (message) =>
      message.reason === "compiler-artifact" &&
      typeof message.executable === "string" &&
      message.executable !== "" &&
      message.profile?.test === true,
  ) as (StepMessage & { executable: string })[];

  const outside = outsideMembers(crates, scope);
  const parts = attributeTestBinaries(lines, crates, outside, executables);
  const texts = parts.map((part) => part.join("\n"));
  if (end.kind === "unexplained") {
    return failEvery(crates, texts, end.reason);
  }
  if (malformed !== undefined) {
    return failEvery(
      crates,
      texts,
      `a line of the test binaries' step that holds a JSON message of cargo is cut short or malformed: ${JSON.stringify(malformed)}`,
    );
  }
  const finished = messages.filter((message) => message.reason === "build-finished");
  if (finished.some((message) => message.success !== true)) {
    return failStopped(crates, texts, buildFailure(lines), outside.names, "cargo test");
  }
  if (finished.length === 0) {
    return failEvery(
      crates,
      texts,
      "cargo's JSON messages of the test binaries' step hold no build-finished, which cargo prints when the build has ended",
    );
  }
  const stranger = executables.find((message) => !memberIds.has(message.package_id ?? ""));
  if (stranger !== undefined) {
    return failEvery(
      crates,
      texts,
      `cargo named the test executable ${stranger.executable} of ${JSON.stringify(stranger.package_id ?? null)}, which is no member of the workspace, while cargo runs the tests of members only`,
    );
  }
  if ("unreadable" in record) {
    return failEvery(
      crates,
      texts,
      `the record of @convesoft/nx-rust's test runner cannot be read: ${record.unreadable}`,
    );
  }
  const broken = record.records.find(
    (entry) => entry.malformed !== undefined || entry.start === undefined,
  );
  if (broken !== undefined) {
    return failEvery(
      crates,
      texts,
      `the record ${broken.file} of @convesoft/nx-rust's test runner is malformed${broken.malformed === undefined ? "" : `: ${JSON.stringify(broken.malformed)}`}`,
    );
  }
  const errors = record.records.flatMap((entry) =>
    entry.after.flatMap((item) => ("error" in item ? [item.error] : [])),
  );
  if (errors.length > 0) {
    return failEvery(
      crates,
      texts,
      `@convesoft/nx-rust's test runner refused to run a test executable: ${[...new Set(errors)].join("; ")}`,
    );
  }
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const records = record.records.map((entry) => ({
    ...entry,
    real: real((entry.start as { program: string }).program),
  }));
  const ended = (entry: (typeof records)[number]) =>
    entry.after.find((item): item is Extract<RecordEntry, { end: unknown }> => "end" in item)?.end;
  const recordFailed = (entry: (typeof records)[number]) => {
    const last = ended(entry);
    return (
      !entry.after.some((item) => "skip" in item) &&
      (last === undefined || !("status" in last) || last.status !== 0)
    );
  };
  const outcomes = crates.map((crate, index): CrateOutcome => {
    const expected = [
      ...new Set(
        executables
          .filter((message) => message.package_id === crate.spec)
          .map((message) => real(message.executable)),
      ),
    ];
    const problems: string[] = [];
    for (const executable of expected) {
      const own = records.filter((entry) => entry.real === executable);
      if (own.length === 0) {
        problems.push(`${executable} has no record, so it never ran through the runner`);
        continue;
      }
      if (own.length > 1) {
        problems.push(`${executable} has ${own.length} records, where it should have one`);
        continue;
      }
      const [only] = own;
      const recordedPackage = (only.start as { package: string }).package;
      if (recordedPackage !== crate.name) {
        problems.push(
          `the record of ${executable} names the package ${JSON.stringify(recordedPackage)}, not ${crate.name}`,
        );
        continue;
      }
      if (only.after.some((item) => "skip" in item)) {
        problems.push(`the runner skipped ${executable}`);
        continue;
      }
      const last = ended(only);
      if (last === undefined) {
        problems.push(
          `the record of ${executable} has no end: the runner started it and was stopped before it ended`,
        );
      } else if ("signal" in last) {
        problems.push(`${executable} was ended by ${last.signal}`);
      } else if (last.status !== 0) {
        problems.push(
          `${executable} exited with status ${last.status}${last.status === 101 ? ", as a test binary does where a test failed" : last.status === 127 ? ", as a program that cannot be loaded or started does" : ""}`,
        );
      }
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
    if (problems.length === 0) {
      return { passed: true, output: texts[index] };
    }
    const noRecords = record.records.length === 0;
    return {
      passed: false,
      output: texts[index],
      message: [
        `${crate.task}: the record of @convesoft/nx-rust's test runner does not show that every test binary of ${crate.name} ran and passed: ${problems.join("; ")}.`,
        ...(noRecords
          ? [
              `The runner left no record at all. Cargo starts it as ${runner.command.map((word) => JSON.stringify(word)).join(" ")} for each test executable: look at NODE_OPTIONS, whose options apply to the runner as to every Node process, and at what keeps Node from starting.`,
            ]
          : []),
      ].join("\n"),
    };
  });
  if (
    end.kind === "failed" &&
    outcomes.every((outcome) => outcome.passed) &&
    !records.some(recordFailed)
  ) {
    return failEvery(
      crates,
      texts,
      "cargo test exited with status 101, and neither a failed build nor the record of @convesoft/nx-rust's test runner explains why",
    );
  }
  return outcomes;
}

// The output of the test binaries' step, per crate: the lines before the
// first `Running` line as compiler output, each block from a `Running` line
// to the crate whose test executable it names, a block of another member's
// executable left out, and cargo's closing list of failed targets to every
// crate. JSON lines before the first block are cargo's messages and shown to
// no one.
function attributeTestBinaries(
  lines: readonly string[],
  crates: readonly OutputCrate[],
  outside: OutsideMembers,
  executables: readonly (StepMessage & { executable: string })[],
): string[][] {
  const { body, list, targets } = closingList(lines, "test");
  const firstBlock = body.findIndex((line) => /^\s+Running /.test(plainLine(line)));
  const prelude = (firstBlock === -1 ? body : body.slice(0, firstBlock)).filter(
    (line) => !line.includes('{"reason":'),
  );
  const parts = attributeText(prelude, crates, outside);
  const owners = executables.map((message) => ({
    name: basename(message.executable).replace(/\.exe$/, ""),
    id: message.package_id ?? "",
  }));
  let target: number[] | "nobody" = crates.map((_, index) => index);
  for (const line of firstBlock === -1 ? [] : body.slice(firstBlock)) {
    if (/^\s+Running /.test(plainLine(line))) {
      const named = owners
        .filter((owner) => plainLine(line).includes(owner.name))
        .sort((a, b) => b.name.length - a.name.length)[0];
      if (named === undefined) {
        target = crates.map((_, index) => index);
      } else {
        const index = crates.findIndex((crate) => crate.spec === named.id);
        target =
          index !== -1 ? [index] : outside.ids.has(named.id) ? "nobody" : crates.map((_, at) => at);
      }
    }
    if (target !== "nobody") {
      for (const index of target) {
        parts[index].push(line);
      }
    }
  }
  const shown = shownList(list, targets, crates);
  for (const part of parts) {
    part.push(...shown);
  }
  return parts;
}

// Cargo's closing list of failed targets as the tasks show it: whole where
// an entry names a crate of the group, and left out where every entry names
// a crate outside it, of which the warnings speak.
function shownList(
  list: readonly string[],
  targets: FailedTargets | undefined,
  crates: readonly OutputCrate[],
): readonly string[] {
  if (targets === undefined || "error" in targets) {
    return list;
  }
  const names = new Set(crates.map((crate) => crate.name));
  return targets.entries.some((entry) => names.has(entry.name)) ? list : [];
}

/**
 * Reads the output of a `cargo test --no-fail-fast` that selected several
 * crates.
 *
 * The output counts only where it is whole: every crate fails, with a
 * message that says why, where cargo ended in a way that the reading cannot
 * explain ({@link CommandEnd}), or where the list of failed targets that
 * ends the output is not exactly what its first line announces, as when
 * cargo was stopped while it printed it, or a line after it is no entry of
 * the list. Only that last list counts: a line that a test prints, which
 * looks like the first line of a list, earlier in the output changes
 * nothing. Unknown counts as failed.
 *
 * When cargo succeeded, every crate passed. When it failed and printed its
 * list of failed targets, which names each package by its bare name, the
 * crates that the list names failed and the others passed; a name in the
 * list that is no crate of the command fails every crate, since the output
 * then cannot tell which crate it belongs to. When it failed without the
 * list, as after a compile error, which stops the run before any test runs,
 * every crate failed, and the message names the crates that did not compile
 * or whose build script failed, and says that the tests of the others were
 * not run, and, where cargo says that it denies warnings, gives
 * the packages with warnings and what denies them as a cause, and what to
 * fix.
 *
 * Each block of the output, from a `Running` or `Doc-tests` line to the next,
 * goes to the crates that have a target of the name in its header, or to
 * the crate that its line `to rerun pass \`-p <name> ...\`` names; a block
 * that it cannot attribute to one crate goes to every crate it could
 * belong to, and the lines before the first block and the closing list go
 * to every crate.
 */
// @mara implements REQ-TEST-RUNNER
export function readTestStep(
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  setting: () => string | undefined = () => undefined,
): CrateOutcome[] {
  // Test output is text: a test may print anything, a line of JSON included.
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
    for (const index of named === -1 ? candidates : [named]) {
      parts[index].push(...block);
    }
    block = [];
  };
  for (const line of body) {
    const header = testBlockTarget(line);
    if (header !== undefined) {
      prelude ??= block;
      flush();
      const owners = all.filter((index) => hasTarget(crates[index], header));
      candidates = owners.length === 0 ? all : owners;
    }
    block.push(line);
  }
  flush();
  for (const part of parts) {
    part.push(...list);
  }
  const texts = parts.map((part) => part.join("\n"));
  if (end.kind === "unexplained") {
    return failEvery(crates, texts, end.reason);
  }
  if (end.kind === "succeeded") {
    return crates.map((_, index) => ({ passed: true, output: texts[index] }));
  }
  if (targets === undefined) {
    return failStopped(
      crates,
      texts,
      buildFailure(prelude ?? body, setting),
      undefined,
      "cargo test",
    );
  }
  if ("error" in targets) {
    return failEvery(crates, texts, targets.error);
  }
  const failedNames = targets.entries.map((entry) => entry.name);
  const unknown = failedNames.filter((name) => !crates.some((crate) => crate.name === name));
  return crates.map((crate, index) => {
    const text = texts[index];
    if (unknown.length > 0) {
      return {
        passed: false,
        output: text,
        message: `${crate.task}: cargo test reported failed test targets of ${describeList(unknown.map((name) => `\`${name}\``))}, which is no crate of this cargo command, so its output does not show whether the tests of ${crate.name} passed.`,
      };
    }
    const own = targets.entries.filter((entry) => entry.name === crate.name);
    return own.length === 0
      ? { passed: true, output: text }
      : {
          passed: false,
          output: text,
          message: `${crate.task}: ${own.length === 1 ? "a test target" : `${own.length} test targets`} of ${crate.name} failed: ${own.map((entry) => entry.text).join(", ")}.`,
        };
  });
}

// The target that a line of `cargo test` that starts a block names: the
// file name of the test executable without its hash, as in `Running
// unittests src/lib.rs (target/debug/deps/good-1a2b3c)`, or the library of
// `Doc-tests good`.
function testBlockTarget(raw: string): string | undefined {
  const line = plainLine(raw);
  const doc = /^\s+Doc-tests (\S+)$/.exec(line);
  if (doc !== null) {
    return doc[1];
  }
  const running = /^\s+Running .*\(([^()]+)\)$/.exec(line);
  if (running === null) {
    return undefined;
  }
  const file = running[1].split(/[\\/]/).at(-1) ?? "";
  return file.replace(/\.exe$/, "").replace(/-[0-9a-f]{16}$/, "");
}

// Whether a crate has a target whose name, as a test executable or a
// library's doctests name it, is `name`.
function hasTarget(crate: OutputCrate, name: string): boolean {
  return (crate.package?.targets ?? []).some(
    (target) => target.name.replace(/-/g, "_") === name.replace(/-/g, "_"),
  );
}

/**
 * Reads the doctest step under `workspace-build`, `cargo test --workspace
 * --doc --no-fail-fast`: cargo decides
 * every doctest as for a plain `cargo test --doc`. Where cargo exits with 0,
 * every crate passes; where it exits with 101, a crate passes where cargo's
 * list of failed targets, the last one and only where it ends the output,
 * names no target of its package; an entry without `-p` names the only
 * member. Every crate fails where cargo exits otherwise, where it fails
 * without a list that ends the output, where the list is not what its first
 * line announces, and where it names a package that is no member. A failing
 * doctest of a member outside the group fails no task: each crate gets a
 * warning that names it.
 *
 * Each crate's output holds the block after a `Doc-tests` line that names
 * its library, and the lines that the output does not attribute to one
 * crate; the blocks of other members are left out.
 */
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
  const libraryOf = (targets: readonly { name: string; kind: string[] }[] | undefined) =>
    (targets ?? [])
      .filter(
        (target) =>
          !target.kind.some((kind) =>
            ["bin", "test", "example", "bench", "custom-build"].includes(kind),
          ),
      )
      .map((target) => target.name.replace(/-/g, "_"));
  const outside = outsideMembers(crates, scope);
  const firstBlock = body.findIndex((line) => /^\s+Doc-tests \S+$/.test(plainLine(line)));
  const prelude = firstBlock === -1 ? body : body.slice(0, firstBlock);
  const verdict = end.kind === "failed" ? (targets ?? buildFailure(prelude, setting)) : undefined;
  const denied = verdict !== undefined && "stopped" in verdict && verdict.stopped !== undefined;
  const parts = attributeText(prelude, crates, outside, denied);
  let target: number[] = crates.map((_, index) => index);
  for (const line of firstBlock === -1 ? [] : body.slice(firstBlock)) {
    const header = /^\s+Doc-tests (\S+)$/.exec(plainLine(line));
    if (header !== null) {
      const library = header[1].replace(/-/g, "_");
      const owners = crates.flatMap((crate, index) =>
        libraryOf(crate.package?.targets).includes(library) ? [index] : [],
      );
      target =
        owners.length > 0
          ? owners
          : scope.members.some(
                (member) =>
                  outside.ids.has(member.id) && libraryOf(member.targets).includes(library),
              )
            ? []
            : crates.map((_, index) => index);
    }
    for (const index of target) {
      parts[index].push(line);
    }
  }
  const shown = shownList(list, targets, crates);
  for (const part of parts) {
    part.push(...shown);
  }
  const texts = parts.map((part) => part.join("\n"));
  if (end.kind === "unexplained") {
    return failEvery(crates, texts, end.reason);
  }
  if (verdict === undefined) {
    return crates.map((_, index) => ({ passed: true, output: texts[index] }));
  }
  if ("stopped" in verdict) {
    return failStopped(crates, texts, verdict, outside.names, "cargo test --doc");
  }
  if ("error" in verdict) {
    return failEvery(crates, texts, verdict.error);
  }
  const names = verdict.entries.map((entry) => entry.name);
  const strangers = names.filter((name) => !scope.members.some((member) => member.name === name));
  if (strangers.length > 0) {
    return failEvery(
      crates,
      texts,
      `cargo reported failed doctests of ${describeList([...new Set(strangers)].map((name) => `\`${name}\``))}, which is no member of the workspace`,
    );
  }
  const beyond = [...new Set(names.filter((name) => outside.names.has(name)))];
  const warning = (crate: OutputCrate) =>
    beyond.length === 0
      ? []
      : [
          `${crate.task}: warning: the doctests of ${describeList(beyond.map((name) => `\`${name}\``))} failed. ${beyond.length === 1 ? "That crate is" : "Those crates are"} outside this run's tasks: under workspace-build, the doctest step runs the doctests of every crate of the workspace, and no task of this run fails for ${beyond.length === 1 ? "it" : "them"}.`,
        ];
  return crates.map((crate, index) => {
    const own = verdict.entries.filter((entry) => entry.name === crate.name);
    const notes = warning(crate);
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

// A test can print a list too. Only the last header and the entire tail
// after it can establish which targets failed.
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
    if (!line.trim()) {
      continue;
    }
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

/** The lines of a step's output, without the empty one after a last newline. */
export function splitLines(output: string): string[] {
  const lines = output.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}
