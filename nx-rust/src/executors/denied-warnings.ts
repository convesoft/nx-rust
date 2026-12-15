import type { DeniedWarnings } from "../cargo/warnings-setting";
import { compareText, formatList } from "../common";
import {
  type CargoMessage,
  compileFailure,
  type CrateOutcome,
  diagnosticLine,
  type OutputCrate,
  packageName,
} from "./cargo-output";

// Fails passing tasks when Cargo denies warnings: under `--message-format=json`, Cargo does not
// fail on warnings or report which crates they would fail.
// @mara implements REQ-BATCHING
export function withDeniedWarnings(
  outcomes: readonly CrateOutcome[],
  messages: readonly CargoMessage[],
  tasks: readonly string[],
  denied: () => DeniedWarnings | undefined,
): CrateOutcome[] {
  if (outcomes.every((outcome) => !outcome.passed)) return [...outcomes];
  const warned = new Set<string>();
  for (const m of messages) {
    if (
      m.reason === "compiler-message" &&
      m.message?.level === "warning" &&
      typeof m.package_id === "string"
    ) {
      warned.add(m.package_id);
    }
  }
  if (warned.size === 0) return [...outcomes];
  const denial = denied();
  if (denial === undefined) return [...outcomes];
  const names = [...new Set([...warned].map((id) => `\`${packageName(id)}\``))].sort(compareText);
  return outcomes.map((outcome, index) => {
    if (!outcome.passed) return outcome;
    const message = `${tasks[index]}: cargo reported warnings in ${formatList(names)}, and warnings are denied: ${denial.source}. Under the JSON messages that this command reads, cargo does not fail on them and does not say which crates they would fail, while the command would have failed as a whole without those messages, so every task of the command that passed fails.`;
    return {
      passed: false,
      output: outcome.output,
      message: outcome.message === undefined ? message : `${outcome.message}\n${message}`,
    };
  });
}

export interface StepWarnings {
  denied: () => DeniedWarnings | undefined;
  setting: () => string | undefined;
}

export interface StoppedByWarnings {
  packages: string[];
  source: string | undefined;
  furtherErrors: boolean;
}

const deniedLine = /^error: warnings are denied by `build\.warnings` configuration$/;
const deniedSummary = /^error: `([^`]+)` \([^)]*\) generated \d+ warnings?\b/;

// Only Cargo's denial line establishes that warnings stopped the step; Cargo starts no new job after the first denial.
// @mara implements REQ-TEST-RUNNER
export function buildFailure(lines: readonly string[], setting?: () => string | undefined) {
  const names = new Set<string>();
  const packages = new Set<string>();
  let denied = false;
  let otherError = false;
  for (const raw of lines) {
    const line = diagnosticLine(raw);
    if (!/^error(?:\[|:)/.test(line)) continue;
    const name = compileFailure(line);
    const warning = deniedSummary.exec(line)?.[1];
    if (name !== undefined) names.add(name);
    else if (warning !== undefined) packages.add(warning);
    else if (deniedLine.test(line)) denied = true;
    else otherError = true;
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
  return formatList(
    names.map((name) =>
      inGroup.has(name)
        ? `\`${name}\``
        : `\`${name}\`, which is outside the selection of this run (${why(name)})`,
    ),
  );
}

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

export function fixOfStoppedByWarnings(stopped: StoppedByWarnings): string {
  return stopped.furtherErrors ? "the warnings and the errors above" : "the warnings";
}
