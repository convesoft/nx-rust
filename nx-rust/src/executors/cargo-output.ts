import { dirname, resolve, sep } from "node:path";
import type { CargoPackage, CargoTarget } from "../cargo/metadata";
import { type BuildSelection, enabledFeatures } from "./build-records";

/**
 * One crate of a cargo command that serves several tasks, as
 * the reading of the command's output needs it.
 */
export interface OutputCrate {
  /** The task, as `<project>:<target>`. */
  task: string;
  /** The crate's package name, by which cargo's human-readable lines name it. */
  name: string;
  /** The crate's package ID specification, which cargo's JSON messages give as `package_id`. */
  spec: string;
  /**
   * The crate's targets, features and dependencies, as `cargo metadata
   * --no-deps` reports them; absent where the step needs none.
   */
  package?: CargoPackage;
  /** The task's feature selection, which decides the targets whose required features are on. */
  selection: BuildSelection;
}

/**
 * Escape sequences that a terminal reads: CSI sequences such as colours, and
 * OSC sequences such as hyperlinks, which cargo writes where
 * `CARGO_TERM_COLOR=always` or `term.hyperlinks` asks for them.
 */
// eslint-disable-next-line no-control-regex
const escapeSequences = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * A line of cargo's human-readable output without terminal escape
 * sequences, which the reading matches, while a task's output keeps the
 * line as cargo wrote it: cargo colours its status lines, errors and lists
 * where `CARGO_TERM_COLOR=always` asks it to, as CI configurations set it.
 * JSON messages are written without them.
 */
export function plainLine(line: string): string {
  return line.includes("\u001b") ? line.replace(escapeSequences, "") : line;
}

// Cargo's progress bar, without escape sequences, as it writes it before a
// carriage return where CARGO_TERM_PROGRESS_WHEN=always asks for it:
// `    Building [========>         ] 1/3: d(test)` padded with spaces.
// In narrow terminals the label shrinks to `:…`, `:...` with Unicode off,
// or just padding.
const progressBar = /^\s*Building \[[ =>]*\] \d+\/\d+(?: *|:…|:\.\.\.|: .*)$/;

// Match compiler diagnostics after Cargo's progress updates, never arbitrary
// carriage returns in a test's output or the list that decides its result.
export function diagnosticLine(line: string): string {
  const plain = plainLine(line).replace(/\r+$/, "");
  const segments = plain.split("\r");
  const last = segments.pop() ?? "";
  return segments.every((segment) => segment === "" || progressBar.test(segment)) ? last : plain;
}

export function compileFailure(line: string): string | undefined {
  return (
    /^error: could not compile `([^`]+)`/.exec(line)?.[1] ??
    /^error: failed to run custom build command for `(\S+) v/.exec(line)?.[1]
  );
}

/** What a step's output shows for one crate. */
export interface CrateOutcome {
  /** Whether cargo's output shows that the crate passed the step. */
  passed: boolean;
  /** The crate's part of the step's output, in order, as text. */
  output: string;
  /** The message that says why the crate did not pass, or a warning about the step; absent otherwise. */
  message?: string;
}

/**
 * How a cargo command ended, as far as the reading of its output trusts it:
 * with status 0, with 101, the status that cargo gives a command that
 * failed, or otherwise, as by a signal, with another status or without
 * starting at all, which the reading cannot explain.
 */
export type CommandEnd =
  | { kind: "succeeded" }
  | { kind: "failed" }
  | { kind: "unexplained"; reason: string };

/**
 * How a cargo command ended ({@link CommandEnd}), from its exit status and
 * signal, or from why it did not start.
 */
export function commandEnd(
  code: number | null,
  signal: string | null,
  failure?: string,
): CommandEnd {
  if (failure === undefined && signal === null && code === 0) {
    return { kind: "succeeded" };
  }
  if (failure === undefined && signal === null && code === 101) {
    return { kind: "failed" };
  }
  return {
    kind: "unexplained",
    reason:
      failure ??
      (signal !== null
        ? `cargo was stopped by ${signal}`
        : `cargo exited with status ${code}, which is neither success nor the status of a command that failed`),
  };
}

/**
 * The members of the workspace of a command that selects the whole
 * workspace, so that the reading can tell a crate
 * outside the group from a crate outside the workspace: what concerns only
 * a member outside the group is left out of every task's output, and a
 * failure there is reported as one outside the selection.
 */
export interface OutputScope {
  /** Every member of the workspace, as `cargo metadata --no-deps` reports it. */
  members: readonly CargoPackage[];
  /** The absolute path of the workspace root, where cargo ran. */
  root: string;
}

/**
 * Fails every crate of a command whose output the reading cannot trust, with
 * a message that says why.
 */
export function failEvery(
  crates: readonly OutputCrate[],
  parts: readonly string[],
  why: string,
): CrateOutcome[] {
  return crates.map((crate, index) => ({
    passed: false,
    output: parts[index] ?? "",
    message: `${crate.task}: ${why}, so the output does not show that ${crate.name} passed. Unknown counts as failed: run the task again, or with --batch=false to see cargo's own result for its crate.`,
  }));
}

/**
 * A unit that cargo compiles for a target: the target in normal mode, or
 * compiled as a test, as its JSON messages tell by `profile.test`.
 */
export interface Unit {
  /** The target's name. */
  name: string;
  /** What the target is, as {@link targetClass} names it. */
  kind: TargetClass;
  /** Whether the unit is the target compiled as a test. */
  test: boolean;
}

/** The kinds of target that the reading tells apart; every library crate type counts as `lib`. */
export type TargetClass = "lib" | "bin" | "test" | "example" | "bench" | "custom-build";

/** The class of a target, from its `kind` list in a `cargo metadata` report or a JSON message. */
export function targetClass(kind: readonly string[]): TargetClass {
  for (const name of ["bin", "test", "example", "bench", "custom-build"] as const) {
    if (kind.includes(name)) {
      return name;
    }
  }
  return "lib";
}

/**
 * The units of a crate that a `build`, `check` or `clippy` command builds
 * whatever else it selects: of
 * the crate's library, binaries, tests, examples and benchmarks, those that
 * the command's flags select and whose required features the task's own
 * selection turns on.
 *
 * Without `--all-targets`, that is the library and the binaries. With it,
 * cargo 1.91.0 and 1.100.0 also compile the examples, and compile as a test
 * every target that `--tests` or `--benches` selects: the library and each
 * binary, test and example whose `test` flag is on, and the library, each
 * binary and each bench target whose `bench` flag is on. The report does
 * not give the `bench` flag, which is on by default for these three kinds,
 * so the library, the binaries and the bench targets count as compiled as
 * tests whatever their flags say. That can only fail a task whose crate
 * turned both flags off, and only when the command fails, while leaving out
 * a unit could pass a task whose test units cargo never reached, as when a
 * dev-dependency does not compile and the crate has no other test target.
 */
// @mara implements REQ-BATCHING
export function expectedUnits(
  pkg: CargoPackage,
  allTargets: boolean,
  selection: BuildSelection,
): Unit[] {
  const enabled = enabledFeatures(
    pkg.name,
    pkg.features ?? {},
    selection,
    optionalDependencies(pkg),
  );
  const turnedOn = (target: CargoTarget) =>
    (target["required-features"] ?? []).every((feature) => enabled.has(feature));
  const units: Unit[] = [];
  for (const target of pkg.targets) {
    const kind = targetClass(target.kind);
    if (kind === "custom-build" || !turnedOn(target)) {
      continue;
    }
    const normal = kind === "lib" || kind === "bin" || (allTargets && kind === "example");
    if (normal) {
      units.push({ name: target.name, kind, test: false });
    }
    if (!allTargets) {
      continue;
    }
    const testFlag = target.test !== false;
    const asTest =
      kind === "lib" ||
      kind === "bin" ||
      kind === "bench" ||
      ((kind === "test" || kind === "example") && testFlag);
    if (asTest) {
      units.push({ name: target.name, kind, test: true });
    }
  }
  return units;
}

// The names under which the crate lists its optional dependencies that no
// platform limits, as `buildRecordSource` gives them for the build records.
function optionalDependencies(pkg: CargoPackage): string[] {
  return [
    ...new Set(
      pkg.dependencies
        .filter((dependency) => dependency.optional === true && !dependency.target)
        .map((dependency) => dependency.rename ?? dependency.name),
    ),
  ];
}

/**
 * One line of a command's output: a JSON message of cargo, a line of text,
 * or a line that starts as a JSON message of cargo and is none, such as one
 * cut short.
 */
type OutputLine = { json: CargoMessage } | { text: string } | { malformed: string };

/** The parts of a JSON message of cargo that the reading uses. */
export interface CargoMessage {
  success?: unknown;
  filenames?: unknown;
  reason?: string;
  package_id?: string;
  target?: { name?: string; kind?: string[] };
  profile?: { test?: boolean };
  message?: { level?: string; rendered?: string | null };
}

/** The members of a workspace outside a group, and how to tell their lines. */
export interface OutsideMembers {
  /** Their package ID specifications. */
  ids: ReadonlySet<string>;
  /** Their package names. */
  names: ReadonlySet<string>;
  /**
   * Whether a line of cargo's text that starts a block concerns one of them
   * alone: a status line that names one by its name and folder, a
   * diagnostic's summary that names one, or a location in its folder.
   */
  ownsLine(line: string): boolean;
  /** The deepest member whose folder holds `path`, relative to the workspace root. */
  atPath(path: string): CargoPackage | undefined;
}

/** The members outside the group of `crates` ({@link OutsideMembers}); none without a scope. */
export function outsideMembers(
  crates: readonly OutputCrate[],
  scope: OutputScope | undefined,
): OutsideMembers {
  const inGroup = new Set(crates.map((crate) => crate.spec));
  const members = scope?.members ?? crates.flatMap((crate) => crate.package ?? []);
  // The deepest folder wins even when an outside member contains a selected
  // one, or a selected member contains an outside one.
  const folders = members
    .map((member) => ({ member, folder: resolve(dirname(member.manifest_path)) }))
    .sort((a, b) => b.folder.length - a.folder.length);
  const outside = scope === undefined ? [] : members.filter((member) => !inGroup.has(member.id));
  const ids = new Set(outside.map((member) => member.id));
  const names = new Set(outside.map((member) => member.name));
  const atPath = (path: string) => {
    const file = resolve(scope?.root ?? ".", path);
    return folders.find(
      ({ folder }) =>
        file === folder || file.startsWith(folder.endsWith(sep) ? folder : folder + sep),
    )?.member;
  };
  return {
    ids,
    names,
    atPath,
    ownsLine: (raw) => {
      const line = diagnosticLine(raw);
      const status = /^\s*[A-Z][a-z]+ (\S+) v\S+ \(([^)]+)\)/.exec(line);
      if (status !== null) {
        return folders.some(
          ({ member, folder }) =>
            ids.has(member.id) && member.name === status[1] && folder === resolve(status[2]),
        );
      }
      const summary = /^warning: `([^`]+)` \(/.exec(line);
      if (summary !== null) {
        return names.has(summary[1]);
      }
      const location = /^\s*-->\s+(.+?):\d+:\d+$/.exec(line)?.[1];
      return location !== undefined && ids.has(atPath(location)?.id ?? "");
    },
  };
}

export interface CargoArtifact {
  packageId: string;
  kinds: readonly string[];
  files: readonly string[];
}

// Cargo writes JSON on stdout and progress on stderr. In the combined
// output the progress bar can occupy the start of a message's line.
export function parseJsonStep(output: string) {
  const messages: CargoMessage[] = [];
  const artifacts: CargoArtifact[] = [];
  const raw = output.split("\n");
  if (raw.at(-1) === "") {
    raw.pop();
  }
  const lines = raw.map((text): OutputLine => {
    const line = text.includes("\r") ? diagnosticLine(text) : text;
    if (!line.startsWith("{")) {
      return { text };
    }
    const cargo = line.startsWith('{"reason":');
    let json: CargoMessage;
    try {
      json = JSON.parse(line);
    } catch {
      return cargo ? { malformed: text } : { text };
    }
    // Artifact readers accept any key order. Only Cargo's reason-first
    // messages count as evidence that the command completed.
    if (
      json.reason === "compiler-artifact" &&
      typeof json.package_id === "string" &&
      Array.isArray(json.target?.kind) &&
      Array.isArray(json.filenames)
    ) {
      artifacts.push({
        packageId: json.package_id,
        kinds: json.target.kind,
        files: json.filenames.filter((file): file is string => typeof file === "string"),
      });
    }
    if (!cargo) {
      return { text };
    }
    messages.push(json);
    return { json };
  });
  return { lines, messages, artifacts };
}

/**
 * Reads the output of a `build`, `check` or `clippy` command with
 * `--keep-going` and `--message-format=json` that selected several crates.
 *
 * The output counts only where it is whole: every crate fails, with a
 * message that says why, where cargo ended in a way that the reading cannot
 * explain ({@link CommandEnd}), where a line that starts as a JSON message is
 * none, as one cut short, where the messages end without `build-finished`,
 * which cargo prints last, or where that message contradicts the exit
 * status. Unknown counts as failed.
 *
 * When cargo succeeded, every crate passed. Otherwise a crate passes only
 * when the messages report an artifact for each of its {@link expectedUnits}
 * and no error for any of its targets. A failed crate's message names its
 * units that cargo did not report and the crates that cargo reported as
 * failed, by their errors, the build scripts that failed and the crates that
 * did not compile; a crate that fails because it needs one of them has no
 * error of its own. Where cargo failed and every crate passed, each gets a
 * warning that cargo failed outside them.
 *
 * Each crate's output holds, in order, the rendered diagnostics of its own
 * package, and every line of text and every diagnostic of another package
 * that the output does not attribute to another crate of the command.
 *
 * @param allTargets Whether the command passed `--all-targets`.
 * @param libraryOnly Whether the command passed `--lib`, as the compile of
 *   `wasm-build` does, so that it builds no binary.
 */
export function readJsonStep(
  { lines, messages }: ReturnType<typeof parseJsonStep>,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  allTargets: boolean,
  scope?: OutputScope,
  libraryOnly = false,
): CrateOutcome[] {
  // The members outside the group, whose own lines no task shows.
  const outside = outsideMembers(crates, scope);
  const bySpec = new Map(crates.map((crate, index) => [crate.spec, index]));
  // The packages that the messages name, by their names, to tell where a
  // line of text that names a package by its name alone is ambiguous.
  const idsByName = new Map<string, Set<string>>();
  for (const message of messages) {
    if (typeof message.package_id === "string") {
      const name = packageName(message.package_id);
      idsByName.set(name, (idsByName.get(name) ?? new Set()).add(message.package_id));
    }
  }
  const owner = textOwner(crates, idsByName);
  const parts = crates.map(() => [] as string[]);
  const everyone = (text: string) => parts.forEach((part) => part.push(text));
  let current: number | undefined;
  let dropped = false;
  for (const line of lines) {
    if ("malformed" in line) {
      everyone(line.malformed);
      continue;
    }
    if ("json" in line) {
      const { json } = line;
      const rendered = json.reason === "compiler-message" ? json.message?.rendered : undefined;
      if (typeof rendered === "string" && rendered !== "") {
        const index = bySpec.get(json.package_id ?? "");
        const text = rendered.replace(/\n$/, "");
        if (index !== undefined) {
          parts[index].push(text);
        } else if (
          !outside.ids.has(json.package_id ?? "") ||
          (json.message?.level ?? "").startsWith("error")
        ) {
          // A member outside the group shows only its errors, which can
          // explain why a task that needs it fails.
          everyone(text);
        }
      }
      continue;
    }
    if (startsBlock(line.text)) {
      current = owner(line.text);
      dropped =
        current === undefined &&
        !diagnosticLine(line.text).startsWith("error") &&
        outside.ownsLine(line.text);
    }
    if (dropped) {
      continue;
    }
    if (current === undefined) {
      everyone(line.text);
    } else {
      parts[current].push(line.text);
    }
  }
  const texts = parts.map((part) => part.join("\n"));
  if (end.kind === "unexplained") {
    return failEvery(crates, texts, end.reason);
  }
  if (lines.some((line) => "malformed" in line)) {
    return failEvery(crates, texts, "a line of cargo's JSON messages is cut short or malformed");
  }
  const finished = messages.filter((message) => message.reason === "build-finished");
  if (finished.length !== 1) {
    return failEvery(
      crates,
      texts,
      finished.length === 0
        ? "cargo's JSON messages end without build-finished, which cargo prints when the build has ended"
        : "cargo's JSON messages hold build-finished more than once",
    );
  }
  const reported = finished[0].success;
  if (reported !== (end.kind === "succeeded")) {
    return failEvery(
      crates,
      texts,
      `cargo's build-finished message says success: ${JSON.stringify(reported)}, while cargo ${end.kind === "succeeded" ? "succeeded" : "failed"}`,
    );
  }
  const failed = failedPackages(lines);
  return crates.map((crate, index) => {
    const text = texts[index];
    if (end.kind === "succeeded") {
      return { passed: true, output: text };
    }
    const errors = messages.some(
      (message) =>
        message.reason === "compiler-message" &&
        message.package_id === crate.spec &&
        (message.message?.level ?? "").startsWith("error"),
    );
    const built = messages.filter(
      (message) => message.reason === "compiler-artifact" && message.package_id === crate.spec,
    );
    const missing = (
      crate.package === undefined
        ? undefined
        : expectedUnits(crate.package, allTargets, crate.selection).filter(
            (unit) => !libraryOnly || unit.kind === "lib",
          )
    )?.filter(
      (unit) =>
        !built.some(
          (message) =>
            message.target?.name === unit.name &&
            targetClass(message.target?.kind ?? []) === unit.kind &&
            (message.profile?.test === true) === unit.test,
        ),
    );
    if (missing !== undefined && missing.length === 0 && !errors) {
      const beyond = failed.filter((name) => outside.names.has(name.slice(1, -1)));
      return {
        passed: true,
        output: text,
        message: `${crate.task}: cargo failed, but not for ${crate.name}: its output shows every target of ${crate.name} that this task builds as built, and no error in it.${failed.length === 0 ? "" : ` cargo reported ${describeList(failed)} as failed.`}${beyond.length === 0 ? "" : ` ${describeList(beyond)} ${beyond.length === 1 ? "is" : "are"} outside the selection of this run: under workspace-build, every cargo command builds the whole workspace, and a failure in a crate that no task of the run needs fails no task.`}`,
      };
    }
    const why =
      missing === undefined
        ? `@convesoft/nx-rust does not know the targets of ${crate.name}, so the output cannot show that they were built`
        : [
            ...(errors ? [`cargo reported errors in ${crate.name}`] : []),
            ...(missing.length > 0
              ? [
                  `cargo did not report ${missing.length === 1 ? "this target" : "these targets"} of ${crate.name} as built: ${missing.map(describeUnit).join(", ")}`,
                ]
              : []),
          ].join(", and ");
    const cause =
      failed.length === 0
        ? "cargo's output names no crate that failed."
        : `cargo reported ${describeList(failed)} as failed: a task fails when its own crate fails or when it needs a crate that failed.`;
    return {
      passed: false,
      output: text,
      message: `${crate.task}: ${why}. ${cause}`,
    };
  });
}

/**
 * Whether a line of cargo's text output starts a block of its own: an
 * error, a warning or a note, or one of cargo's status lines.
 */
export function startsBlock(raw: string): boolean {
  const line = diagnosticLine(raw);
  return (
    /^(error|warning|note)(\[[^\]]*\])?: /.test(line) ||
    /^\s*(Compiling|Checking|Fresh|Finished|Running|Doc-tests|Documenting|Building|Blocking|Downloading|Downloaded|Updating|Locking|Adding|Removing|Packaging|Scraping|Waiting|Dirty|Ignored)\b/.test(
      line,
    )
  );
}

// Which crate of the command a block of text belongs to, from its first
// line: a status line that names the crate with its folder, or an error or
// warning that names it in backquotes, such as "could not compile `core`".
// A name that two packages of the output share, or that the line names
// without a folder while another package has it, belongs to no one crate.
function textOwner(
  crates: readonly OutputCrate[],
  idsByName: ReadonlyMap<string, ReadonlySet<string>>,
): (line: string) => number | undefined {
  return (raw) => {
    const line = diagnosticLine(raw);
    const status = /^\s*[A-Z][a-z]+ (\S+) v\S+ \(([^)]+)\)/.exec(line);
    const quoted = /`([A-Za-z0-9_-]+)(?: v[^ `]+(?: \(([^)]+)\))?)?`/.exec(line);
    const match = status ?? quoted;
    if (match === null) {
      return undefined;
    }
    const [, name, folder] = match;
    const index = crates.findIndex((crate) => crate.name === name);
    if (index === -1) {
      return undefined;
    }
    if (folder !== undefined) {
      const manifest = crates[index].package?.manifest_path;
      return manifest !== undefined && resolve(dirname(manifest)) === resolve(folder)
        ? index
        : undefined;
    }
    const ids = idsByName.get(name);
    return ids === undefined || [...ids].every((id) => id === crates[index].spec)
      ? index
      : undefined;
  };
}

// The packages that cargo reported as failed: those of its error messages,
// those whose build script it could not run and those it could not compile,
// by name, each once, in the order the output names them.
function failedPackages(lines: readonly OutputLine[]): string[] {
  const names: string[] = [];
  for (const line of lines) {
    if ("json" in line) {
      const { json } = line;
      if (
        json.reason === "compiler-message" &&
        (json.message?.level ?? "").startsWith("error") &&
        typeof json.package_id === "string"
      ) {
        names.push(packageName(json.package_id));
      }
      continue;
    }
    if (!("text" in line)) {
      continue;
    }
    const name = compileFailure(diagnosticLine(line.text));
    if (name !== undefined) {
      names.push(name);
    }
  }
  return [...new Set(names)].map((name) => `\`${name}\``);
}

/**
 * The package name in a package ID specification, as cargo's JSON messages
 * give it: `path+file:///repo/crates/core#core-lib@0.1.0` names `core-lib`,
 * and `path+file:///repo/crates/core#0.1.0` the folder's name, `core`.
 */
export function packageName(spec: string): string {
  const fragment = spec.includes("#") ? spec.slice(spec.lastIndexOf("#") + 1) : "";
  const at = fragment.lastIndexOf("@");
  if (at > 0) {
    return fragment.slice(0, at);
  }
  if (fragment !== "" && !/^\d/.test(fragment)) {
    return fragment;
  }
  const base = spec.slice(0, spec.includes("#") ? spec.lastIndexOf("#") : undefined);
  return decodeURIComponent(base.split(/[\\/]/).at(-1) ?? base);
}

function describeUnit(unit: Unit): string {
  const target =
    unit.kind === "lib"
      ? "the library"
      : `the ${unit.kind === "bin" ? "binary" : unit.kind} ${unit.name}`;
  return unit.test ? `${target} compiled as a test` : target;
}

export function describeList(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The files that cargo's JSON messages report for each package's `cdylib`
 * target, by the package's ID, as cargo names it in the messages and in
 * `cargo metadata`: the files of the `compiler-artifact` messages whose name
 * matches `file`, fresh units included, which cargo reports as well. Cargo
 * reports each file where it puts it, in the folder of a triple where one is
 * selected, also the host's, so the artifact targets post-process the file
 * of this command, never one at a path that the plugin derives.
 */
export function reportedCdylibFiles(
  artifacts: readonly CargoArtifact[],
  file: RegExp,
): Map<string, string[]> {
  const libraries = new Map<string, string[]>();
  for (const { packageId, kinds, files } of artifacts) {
    if (kinds.includes("cdylib")) {
      const matches = files.filter((name) => file.test(name));
      libraries.set(packageId, [...(libraries.get(packageId) ?? []), ...matches]);
    }
  }
  return libraries;
}
