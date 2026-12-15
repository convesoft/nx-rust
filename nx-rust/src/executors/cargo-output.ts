import { dirname, resolve, sep } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { formatList, pushMap } from "../common";
import { type BuildSelection, enabledFeatures } from "./build-records";

export interface OutputCrate {
  task: string;
  name: string;
  spec: string;
  package?: CargoPackage;
  selection: BuildSelection;
}

// CSI (colours) and OSC (hyperlinks) escape sequences written under `CARGO_TERM_COLOR=always` / `term.hyperlinks`.
// eslint-disable-next-line no-control-regex
const escapeSequences = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function plainLine(line: string): string {
  return line.includes("\u001b") ? line.replace(escapeSequences, "") : line;
}

// Cargo's progress bar before `\r` under `CARGO_TERM_PROGRESS_WHEN=always` (including narrow-terminal `:…` / `:...`).
const progressBar = /^\s*Building \[[ =>]*\] \d+\/\d+(?: *|:…|:\.\.\.|: .*)$/;

// Strip Cargo's progress updates before matching diagnostics, without masking arbitrary `\r` in test output.
export function diagnosticLine(line: string): string {
  const plain = plainLine(line).replace(/\r+$/, "");
  const segments = plain.split("\r");
  const last = segments.pop() ?? "";
  return segments.every((segment) => segment === "" || progressBar.test(segment)) ? last : plain;
}

export const statusLinePattern = /^\s*[A-Z][a-z]+ (\S+) v\S+ \(([^)]+)\)/;
export const warningSummaryPattern = /^warning: `([^`]+)` \(/;
export const locationPattern = /^\s*-->\s+(.+?):\d+:\d+$/;

export function compileFailure(line: string): string | undefined {
  return (
    /^error: could not compile `([^`]+)`/.exec(line)?.[1] ??
    /^error: failed to run custom build command for `(\S+) v/.exec(line)?.[1]
  );
}

export interface CrateOutcome {
  passed: boolean;
  output: string;
  message?: string;
}

export type CommandEnd =
  | { kind: "succeeded" }
  | { kind: "failed" }
  | { kind: "unexplained"; reason: string };

export function commandEnd(
  code: number | null,
  signal: string | null,
  failure?: string,
): CommandEnd {
  if (failure === undefined && signal === null && (code === 0 || code === 101)) {
    return { kind: code === 0 ? "succeeded" : "failed" };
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

export interface OutputScope {
  members: readonly CargoPackage[];
  root: string;
}

export function splitLines(output: string): string[] {
  const lines = output.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function passEvery(
  crates: readonly OutputCrate[],
  texts: readonly string[],
): CrateOutcome[] {
  return crates.map((_, index) => ({ passed: true, output: texts[index] }));
}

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

export interface Unit {
  name: string;
  kind: TargetClass;
  test: boolean;
}

export type TargetClass = "lib" | "bin" | "test" | "example" | "bench" | "custom-build";

const nonLibKinds = ["bin", "test", "example", "bench", "custom-build"] as const;

export function targetClass(kind: readonly string[]): TargetClass {
  return nonLibKinds.find((name) => kind.includes(name)) ?? "lib";
}

// `cargo metadata` omits the `bench` flag (default true for lib/bin/bench), so under `--all-targets`
// those conservatively count as compiled as tests too (over-requiring is safe; under-requiring could hide a skipped unit).
// @mara implements REQ-BATCHING
export function expectedUnits(
  pkg: CargoPackage,
  allTargets: boolean,
  selection: BuildSelection,
): Unit[] {
  const optionalDeps = [
    ...new Set(
      pkg.dependencies
        .filter((d) => d.optional === true && !d.target)
        .map((d) => d.rename ?? d.name),
    ),
  ];
  const enabled = enabledFeatures(pkg.name, pkg.features ?? {}, selection, optionalDeps);
  const units: Unit[] = [];
  for (const target of pkg.targets) {
    const kind = targetClass(target.kind);
    if (
      kind === "custom-build" ||
      !(target["required-features"] ?? []).every((feature) => enabled.has(feature))
    ) {
      continue;
    }
    if (kind === "lib" || kind === "bin" || (allTargets && kind === "example")) {
      units.push({ name: target.name, kind, test: false });
    }
    if (
      allTargets &&
      (kind === "lib" ||
        kind === "bin" ||
        kind === "bench" ||
        ((kind === "test" || kind === "example") && target.test !== false))
    ) {
      units.push({ name: target.name, kind, test: true });
    }
  }
  return units;
}

type OutputLine = { json: CargoMessage } | { text: string } | { malformed: string };

export interface CargoMessage {
  success?: unknown;
  filenames?: unknown;
  reason?: string;
  package_id?: string;
  executable?: string | null;
  target?: { name?: string; kind?: string[] };
  profile?: { test?: boolean };
  message?: { level?: string; rendered?: string | null };
}

export interface OutsideMembers {
  ids: ReadonlySet<string>;
  names: ReadonlySet<string>;
  ownsLine(line: string): boolean;
  atPath(path: string): CargoPackage | undefined;
}

export function outsideMembers(
  crates: readonly OutputCrate[],
  scope: OutputScope | undefined,
): OutsideMembers {
  const inGroup = new Set(crates.map((crate) => crate.spec));
  const members = scope?.members ?? crates.flatMap((crate) => crate.package ?? []);
  // Deepest folder wins when an outside member contains a selected one or vice versa.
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
      const status = statusLinePattern.exec(line);
      if (status !== null) {
        return folders.some(
          ({ member, folder }) =>
            ids.has(member.id) && member.name === status[1] && folder === resolve(status[2]),
        );
      }
      const summary = warningSummaryPattern.exec(line);
      if (summary !== null) return names.has(summary[1]);
      const location = locationPattern.exec(line)?.[1];
      return location !== undefined && ids.has(atPath(location)?.id ?? "");
    },
  };
}

export interface CargoArtifact {
  packageId: string;
  kinds: readonly string[];
  files: readonly string[];
}

// Cargo writes JSON on stdout and progress on stderr, so a progress bar may precede a JSON line.
// With `embedded = true`, also extracts `{"reason":...}` suffixes after non-newline-terminated test output.
export function parseJsonStep(output: string, embedded = false) {
  const messages: CargoMessage[] = [];
  const artifacts: CargoArtifact[] = [];
  const raw = splitLines(output);
  const lines = raw.map((text): OutputLine => {
    const at = embedded ? text.indexOf('{"reason":') : -1;
    const line = embedded
      ? at === -1
        ? ""
        : text.slice(at)
      : text.includes("\r")
        ? diagnosticLine(text)
        : text;
    if (!line.startsWith("{")) return { text };
    const cargo = embedded || line.startsWith('{"reason":');
    let json: CargoMessage;
    try {
      json = JSON.parse(line);
    } catch {
      return cargo ? { malformed: text } : { text };
    }
    // Artifact readers accept any key order; only Cargo's reason-first messages count as completion evidence.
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
    if (!cargo) return { text };
    messages.push(json);
    return { json };
  });
  return { lines, messages, artifacts, raw };
}

export function readJsonStep(
  { lines, messages }: ReturnType<typeof parseJsonStep>,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  allTargets: boolean,
  scope?: OutputScope,
  libraryOnly = false,
): CrateOutcome[] {
  const outside = outsideMembers(crates, scope);
  const bySpec = new Map(crates.map((crate, index) => [crate.spec, index]));
  // Track package IDs per bare name so ambiguous bare-name text lines are not misattributed.
  const idsByName = new Map<string, Set<string>>();
  const errorSpecs = new Set<string>();
  const builtBySpec = new Map<string, CargoMessage[]>();
  const finished: CargoMessage[] = [];
  for (const m of messages) {
    if (typeof m.package_id === "string") {
      const name = packageName(m.package_id);
      idsByName.set(name, (idsByName.get(name) ?? new Set()).add(m.package_id));
      if (m.reason === "compiler-message" && (m.message?.level ?? "").startsWith("error")) {
        errorSpecs.add(m.package_id);
      } else if (m.reason === "compiler-artifact") {
        pushMap(builtBySpec, m.package_id, m);
      }
    }
    if (m.reason === "build-finished") finished.push(m);
  }
  const owner = textOwner(crates, idsByName);
  const parts = crates.map(() => [] as string[]);
  const everyone = (text: string) => parts.forEach((part) => part.push(text));
  let current: number | undefined;
  let dropped = false;
  let hasMalformed = false;
  for (const line of lines) {
    if ("malformed" in line) {
      hasMalformed = true;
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
          // Keep errors from outside members since they can explain why a dependent task failed.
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
    if (!dropped) {
      if (current === undefined) everyone(line.text);
      else parts[current].push(line.text);
    }
  }
  const texts = parts.map((part) => part.join("\n"));
  const abort = (why: string) => failEvery(crates, texts, why);
  if (end.kind === "unexplained") return abort(end.reason);
  if (hasMalformed) return abort("a line of cargo's JSON messages is cut short or malformed");
  if (finished.length !== 1) {
    return abort(
      finished.length === 0
        ? "cargo's JSON messages end without build-finished, which cargo prints when the build has ended"
        : "cargo's JSON messages hold build-finished more than once",
    );
  }
  const reported = finished[0].success;
  if (reported !== (end.kind === "succeeded")) {
    return abort(
      `cargo's build-finished message says success: ${JSON.stringify(reported)}, while cargo ${end.kind === "succeeded" ? "succeeded" : "failed"}`,
    );
  }
  if (end.kind === "succeeded") return passEvery(crates, texts);
  const failed = failedPackages(lines);
  return crates.map((crate, index) => {
    const text = texts[index];
    const errors = errorSpecs.has(crate.spec);
    const built = builtBySpec.get(crate.spec) ?? [];
    const missing = (
      crate.package === undefined
        ? undefined
        : expectedUnits(crate.package, allTargets, crate.selection).filter(
            (unit) => !libraryOnly || unit.kind === "lib",
          )
    )?.filter(
      (unit) =>
        !built.some(
          (m) =>
            m.target?.name === unit.name &&
            targetClass(m.target?.kind ?? []) === unit.kind &&
            (m.profile?.test === true) === unit.test,
        ),
    );
    if (missing !== undefined && missing.length === 0 && !errors) {
      const beyond = failed.filter((name) => outside.names.has(name.slice(1, -1)));
      return {
        passed: true,
        output: text,
        message: `${crate.task}: cargo failed, but not for ${crate.name}: its output shows every target of ${crate.name} that this task builds as built, and no error in it.${failed.length === 0 ? "" : ` cargo reported ${formatList(failed)} as failed.`}${beyond.length === 0 ? "" : ` ${formatList(beyond)} ${beyond.length === 1 ? "is" : "are"} outside the selection of this run: under workspace-build, every cargo command builds the whole workspace, and a failure in a crate that no task of the run needs fails no task.`}`,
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
        : `cargo reported ${formatList(failed)} as failed: a task fails when its own crate fails or when it needs a crate that failed.`;
    return { passed: false, output: text, message: `${crate.task}: ${why}. ${cause}` };
  });
}

export function startsBlock(raw: string): boolean {
  const line = diagnosticLine(raw);
  return (
    /^(error|warning|note)(\[[^\]]*\])?: /.test(line) ||
    /^\s*(Compiling|Checking|Fresh|Finished|Running|Doc-tests|Documenting|Building|Blocking|Downloading|Downloaded|Updating|Locking|Adding|Removing|Packaging|Scraping|Waiting|Dirty|Ignored)\b/.test(
      line,
    )
  );
}

function textOwner(
  crates: readonly OutputCrate[],
  idsByName: ReadonlyMap<string, ReadonlySet<string>>,
): (line: string) => number | undefined {
  return (raw) => {
    const line = diagnosticLine(raw);
    const match =
      statusLinePattern.exec(line) ?? /`([A-Za-z0-9_-]+)(?: v[^ `]+(?: \(([^)]+)\))?)?`/.exec(line);
    if (match === null) return undefined;
    const [, name, folder] = match;
    const index = crates.findIndex((crate) => crate.name === name);
    if (index === -1) return undefined;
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

function failedPackages(lines: readonly OutputLine[]): string[] {
  const names = new Set<string>();
  for (const line of lines) {
    if ("json" in line) {
      const { json } = line;
      if (
        json.reason === "compiler-message" &&
        (json.message?.level ?? "").startsWith("error") &&
        typeof json.package_id === "string"
      ) {
        names.add(packageName(json.package_id));
      }
    } else if ("text" in line) {
      const name = compileFailure(diagnosticLine(line.text));
      if (name !== undefined) names.add(name);
    }
  }
  return [...names].map((name) => `\`${name}\``);
}

export function packageName(spec: string): string {
  const hash = spec.lastIndexOf("#");
  const fragment = hash === -1 ? "" : spec.slice(hash + 1);
  const at = fragment.lastIndexOf("@");
  if (at > 0) return fragment.slice(0, at);
  if (fragment !== "" && !/^\d/.test(fragment)) return fragment;
  const base = hash === -1 ? spec : spec.slice(0, hash);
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
  return formatList(items);
}

export function quotedList(items: readonly string[]): string {
  return formatList(items.map((item) => `\`${item}\``));
}

export function reportedCdylibFiles(
  artifacts: readonly CargoArtifact[],
  file: RegExp,
): Map<string, string[]> {
  const libraries = new Map<string, string[]>();
  for (const { packageId, kinds, files } of artifacts) {
    if (!kinds.includes("cdylib")) continue;
    for (const name of files) {
      if (file.test(name)) pushMap(libraries, packageId, name);
    }
  }
  return libraries;
}
