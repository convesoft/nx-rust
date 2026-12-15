import type { ExecutorContext } from "@nx/devkit";

export interface CargoInvocation {
  args: string[];
  cwd: string;
  /** Extra environment variables layered over the task environment (e.g. `napi-build`). */
  env?: Readonly<Record<string, string>>;
}

export function cargoEnvironment(
  invocation: CargoInvocation,
  taskEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return invocation.env === undefined ? taskEnv : { ...taskEnv, ...invocation.env };
}

// Single tasks must read `context.isVerbose`, not task env, because a crate's `.env` can override `NX_VERBOSE_LOGGING`.
// @mara implements ADR-VERBOSE-COMMAND
// @mara implements REQ-VERBOSE-COMMAND
export function taskRunsVerbosely(context: Pick<ExecutorContext, "isVerbose">): boolean {
  return context.isVerbose === true;
}

// In Nx 24 batch context always sets `isVerbose: false`; read `process.env` copied from the `nx` process instead.
export function batchRunsVerbosely(batchEnv: NodeJS.ProcessEnv): boolean {
  return batchEnv.NX_VERBOSE_LOGGING === "true";
}

/** Formats `invocation` as copy-pasteable POSIX shell lines for verbose output. */
export function commandBlock(tasks: string, invocation: CargoInvocation): string {
  const assignments = Object.entries(invocation.env ?? {}).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`The variable name ${JSON.stringify(name)} cannot be set in a POSIX shell.`);
    }
    return `${name}=${shellWord(value)}`;
  });
  const command = [...assignments, "cargo", ...invocation.args.map(shellWord)].join(" ");
  return [
    `${tasks}: @convesoft/nx-rust runs cargo as these lines do in a POSIX shell:`,
    `  cd ${shellWord(invocation.cwd)}`,
    `  ${command}`,
    "",
  ].join("\n");
}

export function printCommand(tasks: string, invocation: CargoInvocation): Promise<void> {
  const block = commandBlock(tasks, invocation);
  return new Promise((resolve) => process.stderr.write(block, () => resolve()));
}

// Leaves safe unquoted words alone; quotes leading `=` (zsh expansion) and `#` (comments/zsh globs) in single quotes.
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_\-./:@%+,][A-Za-z0-9_\-./:@%+,=]*$/.test(word)
    ? word
    : `'${word.replace(/'/g, `'\\''`)}'`;
}
