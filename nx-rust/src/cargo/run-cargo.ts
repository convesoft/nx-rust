import { type ChildProcess, spawn } from "node:child_process";

const forwardedSignals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export function forwardSignals(child: Pick<ChildProcess, "kill">): () => void {
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of forwardedSignals) {
    process.on(signal, forward);
  }
  return () => {
    for (const signal of forwardedSignals) {
      process.off(signal, forward);
    }
  };
}

export class CargoError extends Error {
  constructor(
    message: string,
    readonly notStarted: boolean,
    readonly stderr: string,
    readonly subcommand: string,
  ) {
    super(message);
    this.name = "CargoError";
  }
}

/** Runs cargo during graph creation with `RUSTUP_AUTO_INSTALL=0` so rustup never downloads toolchains. */
// @mara implements ADR-GRAPH-NO-TOOLCHAIN-INSTALL
export function runCargoForGraph(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void) => {
      if (!settled) {
        settled = true;
        finish();
      }
    };
    const child = spawn("cargo", args, {
      cwd,
      env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      const reason =
        error.code === "ENOENT" ? `cargo was not found on PATH (${error.message})` : error.message;
      settle(() => reject(new CargoError(reason, true, "", args[0])));
    });
    child.on("close", (code, signal) => {
      const errorOutput = Buffer.concat(stderr).toString("utf8");
      if (code === 0) {
        settle(() => resolve(Buffer.concat(stdout).toString("utf8")));
      } else {
        const reason = signal
          ? `cargo was stopped by ${signal}`
          : `cargo exited with status ${code}`;
        settle(() => reject(new CargoError(reason, false, errorOutput, args[0])));
      }
    });
  });
}
