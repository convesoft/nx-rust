// Selecting runner for `target.<host>.runner` under `workspace-build`.
// Started directly via Node by absolute path; imports only Node built-ins and never resolves via PATH.
// @mara implements ADR-TEST-SELECTING-RUNNER
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";

export const packagesVariable = "NX_RUST_TEST_PACKAGES";
export const recordVariable = "NX_RUST_TEST_RECORD";
export const runnerFailureStatus = 125;

export type RecordEntry =
  | { start: { package: string; program: string } }
  | { skip: true }
  | { error: string }
  | { end: { status: number } | { signal: string } };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function main(): void {
  const program = process.argv[2];
  const args = process.argv.slice(3);
  const pkg = process.env.CARGO_PKG_NAME ?? "";
  const folder = process.env[recordVariable];

  // Record the start exclusively before running anything; fail closed (125) if recording fails.
  let fd: number;
  try {
    if (!folder) throw new Error(`${recordVariable} is not set`);
    // Re-create the folder when someone re-runs a printed verbose command by hand after cleanup.
    mkdirSync(folder, { recursive: true });
    fd = openSync(
      join(
        folder,
        `${process.pid}-${process.hrtime.bigint()}-${Math.random().toString(36).slice(2)}.jsonl`,
      ),
      "wx",
    );
    append(fd, { start: { package: pkg, program: program ?? "" } });
  } catch (error) {
    process.stderr.write(
      `@convesoft/nx-rust's test runner could not record the start of ${program ?? "a test executable"}, so it starts nothing: ${errorText(error)}\n`,
    );
    process.exit(runnerFailureStatus);
  }

  const packages = process.env[packagesVariable];
  const problem =
    pkg === ""
      ? "CARGO_PKG_NAME is missing or empty"
      : !program
        ? "cargo gave it no program to run"
        : packages === undefined
          ? `${packagesVariable} is not set`
          : !/^:(?:[^:\s]+:)+$/.test(packages)
            ? `${packagesVariable} is ${JSON.stringify(packages)}, which is not of the form :a:b:`
            : undefined;
  if (problem !== undefined) {
    process.stderr.write(
      `@convesoft/nx-rust's test runner starts nothing for ${program ?? "a test executable"}: ${problem}.\n`,
    );
    finish(fd, { error: problem });
    process.exit(runnerFailureStatus);
  }

  if (!(packages as string).includes(`:${pkg}:`)) {
    finish(fd, { skip: true });
    process.exit(0);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[packagesVariable];
  delete env[recordVariable];
  superviseChild(
    spawn(resolve(program as string), args, { env, stdio: "inherit" }),
    fd,
    program as string,
  );
}

export interface SupervisedChild {
  kill(signal: NodeJS.Signals): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export interface RunnerEnding {
  raise(signal: NodeJS.Signals): void;
  exit(status: number): void;
}

export const processEnding: RunnerEnding = {
  raise: (signal) => {
    process.kill(process.pid, signal);
  },
  exit: (status) => process.exit(status),
};

// Tests inject a custom `ending` so core-dumping signals are not re-raised on the test runner itself.
export function superviseChild(
  child: SupervisedChild,
  fd: number,
  program: string,
  ending: RunnerEnding = processEnding,
): void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  signals.forEach((signal) => process.on(signal, forward));
  child.on("error", (error) => {
    process.stderr.write(
      `@convesoft/nx-rust's test runner could not start ${program}: ${error.message}\n`,
    );
    // Record shell-like 127 so the task fails when the test binary cannot start.
    finish(fd, { end: { status: 127 } });
    ending.exit(127);
  });
  child.on("exit", (code, signal) => {
    signals.forEach((name) => process.off(name, forward));
    if (signal !== null) {
      finish(fd, { end: { signal } });
      ending.raise(signal);
      // Signals Node ignores (e.g. SIGPIPE) would leave the runner alive; fail closed so cargo never sees success.
      setTimeout(() => ending.exit(runnerFailureStatus), 1000);
      return;
    }
    const status = code ?? runnerFailureStatus;
    finish(fd, { end: { status } });
    ending.exit(status);
  });
}

function append(fd: number, entry: RecordEntry): void {
  writeSync(fd, `${JSON.stringify(entry)}\n`);
}

// Exits 125 if the final record cannot be written, leaving the start record unclosed.
function finish(fd: number, entry: RecordEntry): void {
  try {
    append(fd, entry);
    closeSync(fd);
  } catch (error) {
    process.stderr.write(
      `@convesoft/nx-rust's test runner could not record how ${process.argv[2] ?? "a test executable"} ended: ${errorText(error)}\n`,
    );
    process.exit(runnerFailureStatus);
  }
}

if (require.main === module) main();
