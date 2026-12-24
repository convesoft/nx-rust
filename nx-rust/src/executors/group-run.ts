import type { ExecutorContext } from "@nx/devkit";
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CargoPackage } from "../cargo/metadata";
import { forwardSignals } from "../cargo/run-cargo";
import { deniedWarnings, denyingSetting } from "../cargo/warnings-setting";
import { messageOf } from "../common";
import type { CrateSelection } from "./affected";
import { affectedSelection } from "./affected-run";
import { type CargoInvocation, cargoEnvironment, printCommand } from "./cargo-invocation";
import {
  type CargoArtifact,
  type CommandEnd,
  commandEnd,
  type CrateOutcome,
  type OutputCrate,
  type OutputScope,
  parseJsonStep,
  readJsonStep,
} from "./cargo-output";
import {
  type CargoStep,
  nextestListArguments,
  reportsLibrary,
  runsNextest,
  withToolConfiguration,
} from "./command";
import { type StepWarnings, withDeniedWarnings } from "./denied-warnings";
import {
  junitReportFailure,
  keepCrateReports,
  keepEmptyReports,
  type ListedTests,
  type NextestToolConfiguration,
  nextestEnd,
  parseNextestList,
  readJunitReport,
  readNextestStep,
  removeCrateReports,
  removeToolConfiguration,
  writeToolConfiguration,
} from "./nextest";
import { checksAfterCargo, type GroupInvocation, type PreparedTask } from "./task";
import { packagesVariable, type RecordEntry, recordVariable } from "./test-runner";
import {
  readDoctestStep,
  readTestBinariesStep,
  readTestsBuildStep,
  readTestStep,
  type RunnerRecord,
  type RunnerRecords,
} from "./test-steps";

export interface GroupMember {
  prepared: PreparedTask;
  invocation: GroupInvocation;
  context: ExecutorContext;
}

export interface MemberResult {
  success: boolean;
  output: string;
}

export type LiveOutput = "lines" | "status" | "none";

// Stream lines in Nx's TUI (`NX_TUI=true`); emit one status line per step in other output styles.
// @mara implements REQ-BATCHING
export function batchLiveOutput(batchEnv: NodeJS.ProcessEnv): LiveOutput {
  return batchEnv.NX_TUI === "true" ? "lines" : "status";
}

// Runs each Cargo step for the group into a single combined file (preserving stdout/stderr order),
// attributes per-crate outcomes, and runs post-cargo checks for every passing member.
// @mara implements REQ-INFERRED-TARGETS
// @mara implements REQ-TEST-RUNNER
export async function runGroup(
  members: readonly GroupMember[],
  verbose = false,
  live: LiveOutput = "none",
  observe?: (artifacts: readonly CargoArtifact[]) => void,
): Promise<MemberResult[]> {
  const [first] = members;
  if (first === undefined) return [];
  const { cwd } = first.invocation;
  const steps: CargoStep[] = (
    first.invocation.steps ?? [{ kind: "command", args: first.invocation.args }]
  ).filter(
    (step) =>
      step.kind !== "doctests" || members.some((member) => hasLibrary(member.invocation.package)),
  );
  const crates: OutputCrate[] = members.map(({ prepared, invocation }) => ({
    task: prepared.task,
    name: prepared.crate ?? "",
    spec: invocation.crate?.spec ?? "",
    ...(invocation.package === undefined ? {} : { package: invocation.package }),
    selection: prepared.options,
  }));
  const scope: OutputScope | undefined =
    first.invocation.workspaceMembers === undefined
      ? undefined
      : { members: first.invocation.workspaceMembers, root: cwd };
  const state = members.map(() => ({ failed: false, lines: [] as string[] }));
  const reports = members.map((member) => member.prepared);
  const failReports = (problems: readonly (string | undefined)[]) =>
    problems.forEach((problem, index) => {
      if (problem === undefined) return;
      state[index].lines.push(junitReportFailure(members[index].prepared.task, problem));
      state[index].failed = true;
    });
  // An earlier run's report must not pass for this run's, also where this one fails before its tests.
  failReports(removeCrateReports(reports));
  const label = members.map((member) => member.prepared.task).join(", ");
  const selected = await selectAffected(members, steps, state, verbose);
  if (selected === "none") failReports(keepEmptyReports(reports));
  for (const [index, step] of steps.entries()) {
    if (state.every((entry) => entry.failed)) break;
    if (selected === "none" && (step.kind === "nextest" || index === 0)) continue;
    const record =
      step.kind === "test-binaries" ? mkdtempSync(join(tmpdir(), "nx-rust-record-")) : undefined;
    const toolConfiguration: NextestToolConfiguration | undefined = runsNextest(step)
      ? writeToolConfiguration()
      : undefined;
    const packages = `:${crates.map((crate) => crate.name).join(":")}:`;
    const invocation: CargoInvocation = {
      args:
        toolConfiguration === undefined
          ? step.args
          : withToolConfiguration(step.args, toolConfiguration.file),
      cwd,
      ...(record === undefined
        ? first.invocation.env === undefined
          ? {}
          : { env: first.invocation.env }
        : {
            env: {
              ...first.invocation.env,
              [packagesVariable]: packages,
              [recordVariable]: record,
            },
          }),
    };
    try {
      if (live === "status") {
        await writeStderr(
          `@convesoft/nx-rust: cargo ${step.args[0]} for ${members
            .map((member) => member.prepared.crate ?? member.prepared.task.split(":")[0])
            .join(", ")} (step ${index + 1} of ${steps.length})\n`,
        );
      }
      // Without the plugin's temporary tool configuration, which is gone once the step has ended.
      if (verbose) await printCommand(label, { ...invocation, args: step.args });
      const run = await runCaptured(invocation, first.prepared.env, live === "lines");
      let unexplained: string | undefined;
      let outcomes: CrateOutcome[];
      const stepEnv = () => cargoEnvironment(invocation, first.prepared.env);
      const warnings: StepWarnings = {
        denied: () => deniedWarnings(cwd, stepEnv()),
        setting: () => denyingSetting(cwd, stepEnv()),
      };
      if (toolConfiguration !== undefined && step.kind === "nextest") {
        const end = nextestEnd(run.code, run.signal, run.failure);
        unexplained = end.kind === "unexplained" ? end.reason : undefined;
        const report = readJunitReport(toolConfiguration.report);
        // Exit 100 means a test failed or aborted early; list tests to see what was expected to run.
        let listed: ListedTests | undefined;
        if (end.kind === "tests-failed" && "cases" in report && step.listArgs !== undefined) {
          const list: CargoInvocation = { ...invocation, args: step.listArgs };
          if (verbose) await printCommand(label, list);
          listed = await listNextestTests(list, first.prepared.env);
        }
        outcomes = readNextestStep(
          run.output,
          end,
          crates,
          scope,
          report,
          listed,
          selected === "some",
          warnings.setting,
        );
      } else {
        const end = commandEnd(run.code, run.signal, run.failure);
        unexplained = end.kind === "unexplained" ? end.reason : undefined;
        outcomes = readStep(
          step,
          run.output,
          end,
          crates,
          members,
          scope,
          record,
          packages,
          first.invocation.runner,
          warnings,
          observe,
        );
      }
      outcomes.forEach((outcome, at) => {
        const entry = state[at];
        if (outcome.output !== "") entry.lines.push(outcome.output);
        if (unexplained !== undefined)
          entry.lines.push(`${members[at].prepared.task}: ${unexplained}.`);
        if (outcome.message !== undefined) entry.lines.push(outcome.message);
        if (!outcome.passed) entry.failed = true;
      });
      if (toolConfiguration !== undefined) {
        failReports(keepCrateReports(toolConfiguration.report, reports));
      }
    } finally {
      if (record !== undefined) removeRecord(record);
      if (toolConfiguration !== undefined) removeToolConfiguration(toolConfiguration);
    }
  }
  const checks = await checksAfterCargo(
    members.map(({ context, invocation }, index) => ({
      context,
      invocation: state[index].failed
        ? {}
        : members.length > 1
          ? sharedCommandChecks(invocation)
          : invocation,
    })),
  );
  return state.map(({ failed, lines }, index) => {
    const { failures, warnings } = checks[index];
    return {
      success: !failed && failures.length === 0,
      output: [...lines, ...warnings, ...failures].join("\n"),
    };
  });
}

async function selectAffected(
  members: readonly GroupMember[],
  steps: CargoStep[],
  state: { failed: boolean; lines: string[] }[],
  verbose: boolean,
): Promise<"some" | "none" | undefined> {
  const [first] = members;
  const step = steps[0];
  if (
    first === undefined ||
    step === undefined ||
    first.prepared.target !== "test" ||
    first.prepared.testRunner !== "nextest" ||
    !members.some((member) => member.prepared.testMode?.selects === true)
  ) {
    return undefined;
  }
  const outcome = await affectedSelection(
    members.map(({ prepared, context }) => ({ prepared, context })),
    first.invocation.affectedMembers ?? [],
    step.args,
    verbose,
  );
  const mode = first.prepared.testMode?.mode;
  const baseline = mode?.kind === "affected" ? mode.commits.join(",") : "";
  if (outcome.kind === "full") {
    members.forEach((member, index) => {
      if (member.prepared.testMode?.selects === true) {
        state[index].lines.push(
          `${member.prepared.task}: runs the full suite, because ${outcome.reason}.`,
        );
      }
    });
    return undefined;
  }
  members.forEach((member, index) => {
    state[index].lines.push(
      selectionLine(
        member.prepared.task,
        member.prepared.crate ?? "",
        outcome.crates.get(member.prepared.crate ?? ""),
        baseline,
      ),
    );
  });
  if (outcome.filtersets.length === 0) return "none";
  const args = [...withoutFiltersets(step.args), ...outcome.filtersets];
  steps[0] = {
    ...step,
    args,
    ...(step.listArgs === undefined ? {} : { listArgs: nextestListArguments(args) }),
  };
  return "some";
}

function withoutFiltersets(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-E") {
      index += 1;
      continue;
    }
    kept.push(args[index]);
  }
  return kept;
}

export function selectionLine(
  task: string,
  crate: string,
  selection: CrateSelection | undefined,
  baseline: string,
): string {
  if (selection?.kind === "all") {
    return `${task}: runs all tests of ${crate}, because ${selection.reasons.slice(0, 3).join("; ")}${selection.reasons.length > 3 ? `; and ${selection.reasons.length - 3} more` : ""}.`;
  }
  const count = [...(selection?.tests.values() ?? [])].reduce((sum, tests) => sum + tests.size, 0);
  if (count === 0 && selection?.integration === undefined) {
    return `${task}: no test of ${crate} is selected: the coverage baseline ${baseline} shows no test of ${crate} that runs the changed code, and no change that coverage cannot follow is among the inputs of its tests, so no test of ${crate} can be affected as far as the plugin can see. Its doctests still run. This result stands for affected mode only, never for the full suite.`;
  }
  const parts = [
    ...(count === 0
      ? []
      : [
          `${count} ${count === 1 ? "test" : "tests"} of ${crate} that cargo-affected selected against the coverage baseline ${baseline}`,
        ]),
    ...(selection?.integration === undefined
      ? []
      : [`every integration test of ${crate}, because ${selection.integration}`]),
  ];
  return `${task}: runs a subset of its tests for this change: ${parts.join(", and ")}. This result stands for affected mode only, never for the full suite.`;
}

// Under `hakari`, a shared command compares every workspace member's digest after cargo.
// @mara implements REQ-EXTERNAL-DEPS
export function sharedCommandChecks(invocation: GroupInvocation): GroupInvocation {
  const digests = invocation.digests;
  return digests?.kind === "check" && digests.sharedMembers !== undefined
    ? { ...invocation, digests: { ...digests, members: digests.sharedMembers } }
    : invocation;
}

// `cargo test --doc` fails for crates without a library target.
export function hasLibrary(pkg: CargoPackage | undefined): boolean {
  return (pkg?.targets ?? []).some(
    (target) =>
      !target.kind.some((kind) =>
        ["bin", "test", "example", "bench", "custom-build"].includes(kind),
      ),
  );
}

function readStep(
  step: CargoStep,
  output: string,
  end: CommandEnd,
  crates: readonly OutputCrate[],
  members: readonly GroupMember[],
  scope: OutputScope | undefined,
  record: string | undefined,
  packages: string,
  runner: readonly string[] | undefined,
  warnings: StepWarnings,
  observe?: (artifacts: readonly CargoArtifact[]) => void,
): CrateOutcome[] {
  // Single non-workspace crate passes by exit code, except artifact targets that emit JSON messages.
  if (members.length === 1 && scope === undefined && !reportsLibrary(members[0].prepared.target)) {
    return [{ passed: end.kind === "succeeded", output }];
  }
  switch (step.kind) {
    case "tests-build":
      return readTestsBuildStep(output, end, crates, scope as OutputScope, warnings.setting);
    case "test-binaries":
      return readTestBinariesStep(
        output,
        end,
        crates,
        scope as OutputScope,
        readRecords(record as string),
        { command: runner ?? [], packages },
      );
    case "doctests":
      return scope === undefined
        ? readTestStep(output, end, crates, warnings.setting)
        : readDoctestStep(output, end, crates, scope, warnings.setting);
    case "nextest":
      throw new Error("A nextest step is read from its JUnit report (readNextestStep).");
    case "command":
      return sharedOutcomes(members, crates, output, end, scope, warnings, observe);
  }
}

function sharedOutcomes(
  members: readonly GroupMember[],
  crates: readonly OutputCrate[],
  output: string,
  end: CommandEnd,
  scope: OutputScope | undefined,
  warnings: StepWarnings,
  observe?: (artifacts: readonly CargoArtifact[]) => void,
): CrateOutcome[] {
  const { target, options } = members[0].prepared;
  switch (target) {
    case "build":
    case "napi-build":
    case "wasm-build":
    case "check":
    case "lint": {
      const parsed = parseJsonStep(output);
      observe?.(parsed.artifacts);
      const allTargets = (target === "check" || target === "lint") && options.allTargets === true;
      return withDeniedWarnings(
        readJsonStep(parsed, end, crates, allTargets, scope, target === "wasm-build"),
        parsed.messages,
        crates.map((crate) => crate.task),
        warnings.denied,
      );
    }
    case "test":
      return readTestStep(output, end, crates, warnings.setting);
    default:
      return crates.map((crate) =>
        end.kind === "succeeded"
          ? { passed: true, output }
          : {
              passed: false,
              output,
              message: `${crate.task}: cargo failed, and its output does not show which of the crates of this cargo command failed, so it does not show that ${crate.name} passed.`,
            },
      );
  }
}

async function listNextestTests(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
): Promise<ListedTests> {
  return new Promise((resolve) => {
    const child = spawn("cargo", invocation.args, {
      cwd: invocation.cwd,
      env: cargoEnvironment(invocation, taskEnv),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) =>
      resolve({ unreadable: `cargo nextest list could not be started: ${error.message}` }),
    );
    child.on("close", (code, signal) => {
      if (code !== 0) {
        const tail = Buffer.concat(stderr).toString("utf8").trim().split("\n").slice(-3).join(" ");
        resolve({
          unreadable: `cargo nextest list ${signal === null ? `exited with status ${code}` : `was stopped by ${signal}`}${tail === "" ? "" : `: ${tail}`}`,
        });
        return;
      }
      resolve(parseNextestList(Buffer.concat(stdout).toString("utf8")));
    });
  });
}

export function readRecords(folder: string): RunnerRecords {
  let files: string[];
  try {
    files = readdirSync(folder).sort();
  } catch (error) {
    return { unreadable: messageOf(error) };
  }
  const records: RunnerRecord[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(folder, file), "utf8");
    } catch (error) {
      return { unreadable: messageOf(error) };
    }
    const record: RunnerRecord = { file, after: [] };
    const lines = text.split("\n").filter((line) => line !== "");
    for (const [index, line] of lines.entries()) {
      let entry: RecordEntry;
      try {
        entry = JSON.parse(line) as RecordEntry;
      } catch {
        record.malformed ??= line;
        continue;
      }
      if (index === 0 && "start" in entry) record.start = entry.start;
      else if (index > 0 && !("start" in entry)) record.after.push(entry);
      else record.malformed ??= line;
    }
    records.push(record);
  }
  return { records };
}

function removeRecord(folder: string): void {
  try {
    chmodSync(folder, 0o700);
  } catch {
    // Already gone or not ours; rmSync handles cleanup either way.
  }
  rmSync(folder, { recursive: true, force: true });
}

interface CapturedRun {
  code: number | null;
  signal: string | null;
  output: string;
  failure?: string;
}

async function runCaptured(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
  showLines: boolean,
): Promise<CapturedRun> {
  const folder = mkdtempSync(join(tmpdir(), "nx-rust-"));
  const file = join(folder, "output");
  let fd: number | undefined = openSync(file, "w");
  const shown = showLines ? new LineForwarder(file) : undefined;
  try {
    const end = await new Promise<{
      code: number | null;
      signal: string | null;
      failure?: string;
    }>((resolve) => {
      const child = spawn("cargo", invocation.args, {
        cwd: invocation.cwd,
        env: cargoEnvironment(invocation, taskEnv),
        stdio: ["ignore", fd, fd],
      });
      const stopForwarding = forwardSignals(child);
      const finish = (result: { code: number | null; signal: string | null; failure?: string }) => {
        stopForwarding();
        resolve(result);
      };
      child.on("error", (error: NodeJS.ErrnoException) =>
        finish({
          code: null,
          signal: null,
          failure:
            error.code === "ENOENT"
              ? `cargo was not found on PATH (${error.message})`
              : `cargo could not be started: ${error.message}`,
        }),
      );
      child.on("close", (code, signal) => finish({ code, signal }));
    });
    closeSync(fd);
    fd = undefined;
    await shown?.stop();
    return {
      code: end.code,
      signal: end.signal,
      output: readFileSync(file, "utf8").replace(/\n$/, ""),
      ...(end.failure === undefined ? {} : { failure: end.failure }),
    };
  } finally {
    shown?.close();
    if (fd !== undefined) closeSync(fd);
    rmSync(folder, { recursive: true, force: true });
  }
}

// Streams non-JSON lines and rendered `compiler-message` diagnostics from the capture file to stderr.
class LineForwarder {
  private readonly fd: number;
  private offset = 0;
  private partial = "";
  private readonly decoder = new StringDecoder("utf8");
  private readonly timer: NodeJS.Timeout;

  constructor(file: string) {
    this.fd = openSync(file, "r");
    this.timer = setInterval(() => this.pump(), 100);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.pump();
    this.partial += this.decoder.end();
    if (this.partial !== "") {
      this.emit(this.partial);
      this.partial = "";
    }
    await writeStderr("");
  }

  close(): void {
    clearInterval(this.timer);
    try {
      closeSync(this.fd);
    } catch {
      // Closed already.
    }
  }

  private pump(): void {
    const size = fstatSync(this.fd).size;
    if (size <= this.offset) return;
    const buffer = Buffer.alloc(size - this.offset);
    const read = readSync(this.fd, buffer, 0, buffer.length, this.offset);
    this.offset += read;
    const text = this.partial + this.decoder.write(buffer.subarray(0, read));
    const lines = text.split("\n");
    this.partial = lines.pop() ?? "";
    for (const line of lines) this.emit(line);
  }

  private emit(line: string): void {
    if (line.startsWith('{"reason":')) {
      try {
        const message = JSON.parse(line) as {
          reason?: string;
          message?: { rendered?: string | null };
        };
        const rendered = message.reason === "compiler-message" ? message.message?.rendered : null;
        if (typeof rendered === "string" && rendered !== "") {
          process.stderr.write(rendered.endsWith("\n") ? rendered : `${rendered}\n`);
        }
        return;
      } catch {
        // Not cargo's JSON; print verbatim.
      }
    }
    process.stderr.write(`${line}\n`);
  }
}

function writeStderr(text: string): Promise<void> {
  return new Promise((resolve) => process.stderr.write(text, () => resolve()));
}
