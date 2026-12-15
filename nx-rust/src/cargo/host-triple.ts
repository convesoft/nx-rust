import { spawnSync } from "node:child_process";

/** Runs `rustc` with `RUSTUP_AUTO_INSTALL=0` and returns stdout on exit 0. */
export function probeRustc(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const run = spawnSync("rustc", args, {
    cwd,
    env: { ...env, RUSTUP_AUTO_INSTALL: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return run.error || run.status !== 0 ? undefined : (run.stdout ?? "");
}

/** Host triple from `rustc -vV` in `cwd` (without triggering rustup auto-install). */
export function hostTriple(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const stdout = probeRustc(["-vV"], cwd, env);
  return stdout === undefined ? undefined : /^host: (\S+)$/m.exec(stdout)?.[1];
}
