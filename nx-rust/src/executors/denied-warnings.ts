import type { DeniedWarnings } from "../cargo/warnings-setting";
import {
  type CargoMessage,
  compileFailure,
  diagnosticLine,
  type CrateOutcome,
  describeList,
  type OutputCrate,
  packageName,
} from "./cargo-output";

/**
 * The packages for which a command's JSON messages report a warning: a
 * `compiler-message` whose level is `warning`, by the package ID
 * specification that the message names.
 */
function warnedPackages(messages: readonly CargoMessage[]): Set<string> {
  const warned = new Set<string>();
  for (const message of messages) {
    if (
      message.reason === "compiler-message" &&
      message.message?.level === "warning" &&
      typeof message.package_id === "string"
    ) {
      warned.add(message.package_id);
    }
  }
  return warned;
}

/**
 * Fails every task that passed a step of `build`, `check`, `lint`,
 * `napi-build` or `wasm-build` with JSON messages where the messages report
 * a warning and Cargo denies warnings for the command. Under `--message-format=json`
 * cargo neither fails on them nor
 * says which crates a warning would fail; had
 * it applied the setting, the step's command would have failed as a whole.
 *
 * @param tasks The step's tasks, as `<project>:<target>`, in the order of
 *   `outcomes`.
 * @param denied Whether Cargo denies warnings for the command, asked only
 *   where the messages report a warning and a task passed.
 * @returns The outcomes, with each task that passed failed where warnings
 *   are denied.
 */
// @mara implements REQ-BATCHING
export function withDeniedWarnings(
  outcomes: readonly CrateOutcome[],
  messages: readonly CargoMessage[],
  tasks: readonly string[],
  denied: () => DeniedWarnings | undefined,
): CrateOutcome[] {
  if (outcomes.every((outcome) => !outcome.passed)) {
    return [...outcomes];
  }
  const warned = warnedPackages(messages);
  if (warned.size === 0) {
    return [...outcomes];
  }
  const denial = denied();
  if (denial === undefined) {
    return [...outcomes];
  }
  const names = [...new Set([...warned].map((id) => `\`${packageName(id)}\``))].sort();
  return outcomes.map((outcome, index) => {
    if (!outcome.passed) {
      return outcome;
    }
    const message = `${tasks[index]}: cargo reported warnings in ${describeList(names)}, and warnings are denied: ${denial.source}. Under the JSON messages that this command reads, cargo does not fail on them and does not say which crates they would fail, while the command would have failed as a whole without those messages, so every task of the command that passed fails.`;
    return {
      passed: false,
      output: outcome.output,
      message: outcome.message === undefined ? message : `${outcome.message}\n${message}`,
    };
  });
}

/** How a step's reading asks about Cargo's `build.warnings` for its command. */
export interface StepWarnings {
  /** Whether Cargo denies warnings, for a step whose JSON messages cargo does not fail on. */
  denied: () => DeniedWarnings | undefined;
  /** What sets the warnings to `deny`, for a step whose own output says they are denied. */
  setting: () => string | undefined;
}

/**
 * Where a test step stopped because Cargo denies warnings, as cargo's own
 * output says.
 */
export interface StoppedByWarnings {
  /** The packages whose warnings cargo reports as denied, each once, in order. */
  packages: string[];
  /** What denies them, as `denyingSetting` names it, if anything that the plugin reads does. */
  source: string | undefined;
  /**
   * Whether cargo reported errors besides the denial and its summaries while
   * it named no crate that did not compile, whose errors those would be.
   */
  furtherErrors: boolean;
}

// Cargo's line after the summary of a unit whose warnings it denies.
const deniedLine = /^error: warnings are denied by `build\.warnings` configuration$/;
// Cargo's summary of a unit's warnings, which starts with `error:` where it
// denies them and with `warning:` otherwise.
const deniedSummary = /^error: `([^`]+)` \([^)]*\) generated \d+ warnings?\b/;

// Only Cargo's denial line establishes that warnings stopped this step.
// Cargo starts no new job after the first denial, so the summaries name
// only the packages it compiled before it stopped.
// @mara implements REQ-TEST-RUNNER
export function buildFailure(lines: readonly string[], setting?: () => string | undefined) {
  const names = new Set<string>();
  const packages = new Set<string>();
  let denied = false;
  let otherError = false;
  for (const raw of lines) {
    const line = diagnosticLine(raw);
    if (!/^error(?:\[|:)/.test(line)) {
      continue;
    }
    const name = compileFailure(line);
    const warning = deniedSummary.exec(line)?.[1];
    if (name !== undefined) {
      names.add(name);
    } else if (warning !== undefined) {
      packages.add(warning);
    } else if (deniedLine.test(line)) {
      denied = true;
    } else {
      otherError = true;
    }
  }
  const stopped =
    denied && setting !== undefined
      ? {
          packages: [...packages],
          source: setting(),
          furtherErrors: names.size === 0 && otherError,
        }
      : undefined;
  return { names: [...names], stopped };
}

/**
 * The packages with warnings, as a test step's message names them: each in
 * backquotes, and each that is no crate of the group marked as outside the
 * selection of the run, with why cargo compiled it. In a step that selects
 * the whole workspace, `outsideMembers` holds the names of the members
 * outside the group, which the step compiles as members, while it compiles
 * any other package for a crate of the workspace; in a step that selects its
 * crates (`outsideMembers` undefined), cargo compiles it for one of those.
 */
export function describeWarnedPackages(
  names: readonly string[],
  crates: readonly OutputCrate[],
  outsideMembers: ReadonlySet<string> | undefined,
): string {
  const inGroup = new Set(crates.map((crate) => crate.name));
  const why = (name: string) =>
    outsideMembers === undefined
      ? "cargo compiles it for a crate that this run selects"
      : outsideMembers.has(name)
        ? "under workspace-build, cargo test compiles the tests and libraries of every crate of the workspace"
        : "cargo compiles it for a crate of the workspace";
  return describeList(
    names.map((name) =>
      inGroup.has(name)
        ? `\`${name}\``
        : `\`${name}\`, which is outside the selection of this run (${why(name)})`,
    ),
  );
}

/**
 * The cause of a test step's stop by denied warnings, as a message names
 * it: the packages with warnings, as `describe` names them, and what denies
 * them, worded as the JSON compile steps' message words it
 * ({@link withDeniedWarnings}), and, where cargo reported further errors,
 * that it did.
 */
export function describeStoppedByWarnings(
  stopped: StoppedByWarnings,
  describe: (names: readonly string[]) => string,
): string {
  const setting =
    stopped.source === undefined
      ? "warnings are denied by Cargo's build.warnings setting, as cargo says"
      : `warnings are denied: ${stopped.source}`;
  const cause =
    stopped.packages.length === 0
      ? `${setting}, and cargo's output names no package with warnings; its diagnostics above show them`
      : `cargo reported warnings in ${describe(stopped.packages)}, and ${setting}`;
  return stopped.furtherErrors
    ? `${cause}, and because cargo reported further errors above`
    : cause;
}

/** What a message about a stop by denied warnings asks to fix. */
export function fixOfStoppedByWarnings(stopped: StoppedByWarnings): string {
  return stopped.furtherErrors ? "the warnings and the errors above" : "the warnings";
}
