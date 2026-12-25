import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { testRunFolder } from "./test-run";

const unsetVariables = [
  "RUSTUP_TOOLCHAIN",
  "CARGO_BUILD_TARGET",
  "CARGO_TARGET_DIR",
  "CARGO_BUILD_TARGET_DIR",
  "CARGO_BUILD_BUILD_DIR",
];

/** Variables that trigger Nx's AI-agent detection (`isAiAgent()` in Nx 24) plus `AI_AGENT`. */
const agentVariables = [
  "AI_AGENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "CODEX_THREAD_ID",
  "COMPOSER_NO_INTERACTION",
  "COPILOT_CLI",
  "CURSOR_TRACE_ID",
  "GEMINI_CLI",
  "OPENCODE",
  "REPL_ID",
  "SUPERSET_AGENT_ID",
  "VSCODE_AGENT",
];

/** Variables that Vitest sets in its test processes, which the commands of a user do not have. */
const vitestVariables = [
  "BASE_URL",
  "DEV",
  "FORCE_TTY",
  "MODE",
  "PROD",
  "SSR",
  "TEST",
  "VITEST",
  "VITEST_MODE",
  "VITEST_POOL_ID",
  "VITEST_WORKER_ID",
];

const leftOut = new Set([
  ...unsetVariables,
  ...agentVariables,
  ...vitestVariables,
  // Avoid Node's `NO_COLOR` ignored warning alongside Nx's `FORCE_COLOR`.
  "FORCE_COLOR",
  "NO_COLOR",
  "NODE_DISABLE_COLORS",
  "GITHUB_ACTIONS",
]);

export const HARNESS_TIMEOUT = 120_000;

/**
 * Isolated env for `nx` / `cargo` commands in fixtures:
 * - Strips outer `NX_*`, toolchain/target overrides, AI-agent, Vitest, colour, and `GITHUB_ACTIONS` vars
 *   (keeps sandbox vars so Nx still degrades gracefully if sockets are restricted).
 * - Puts rustup first on `PATH` so `nx:run-commands`'s Node folder cannot shadow rustup proxies.
 * - Sets `CI=false` (consistent non-CI Nx/pnpm), `NX_DAEMON=false`, `NX_USE_LOCAL=true` (stops
 *   daemon downloading `nx@latest`), `RUSTUP_AUTO_INSTALL=0`, `DISABLE_V8_COMPILE_CACHE=1`
 *   (parallel tasks tear v8-compile-cache-lib), `NX_SKIP_NATIVE_FILE_CACHE=true`, and scopes
 *   `NODE_COMPILE_CACHE` to the test run folder.
 */
export function testEnvironment(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("NX_") && !leftOut.has(name)) {
      env[name] = value;
    }
  }
  env.CI = "false";
  const rustup = findExecutable("rustup", env.PATH ?? "");
  if (rustup) {
    const folder = resolve(rustup, "..");
    const rest = (env.PATH ?? "").split(delimiter).filter((entry) => resolve(entry) !== folder);
    env.PATH = [folder, ...rest].join(delimiter);
  }
  env.NX_DAEMON = "false";
  env.NX_USE_LOCAL = "true";
  env.RUSTUP_AUTO_INSTALL = "0";
  env.DISABLE_V8_COMPILE_CACHE = "1";
  env.NX_SKIP_NATIVE_FILE_CACHE = "true";
  const run = testRunFolder();
  if (run !== undefined) {
    env.NODE_COMPILE_CACHE = join(run, "compile-cache");
  } else {
    delete env.NODE_COMPILE_CACHE;
    env.NX_COMPILE_CACHE = "false";
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[name];
    } else {
      env[name] = value;
    }
  }
  return env;
}

export function findExecutable(name: string, path: string, skip?: string): string | undefined {
  const skipped = skip === undefined ? undefined : resolve(skip);
  for (const folder of path.split(delimiter)) {
    if (!folder || (skipped !== undefined && resolve(folder) === skipped)) continue;
    const candidate = join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/** Looks up a Cargo tool in `process.env[envVar]`, `PATH`, then `$CARGO_HOME/bin`. */
export function cargoToolFolder(tool: string, envVar: string): string | undefined {
  const named = process.env[envVar];
  const home = process.env.CARGO_HOME || join(homedir(), ".cargo");
  return [
    ...(named ? [named] : []),
    ...(process.env.PATH ?? "").split(delimiter),
    join(home, "bin"),
  ].find((folder) => folder !== "" && existsSync(join(folder, tool)));
}

export const gitIdentityEnv: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "nx-rust",
  GIT_AUTHOR_EMAIL: "nx-rust@example.com",
  GIT_COMMITTER_NAME: "nx-rust",
  GIT_COMMITTER_EMAIL: "nx-rust@example.com",
};

export function gitIn(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    env: testEnvironment(gitIdentityEnv),
    encoding: "utf8",
  });
}

export function initGitRepository(root: string): string {
  gitIn(root, ["init", "-q", "-b", "main"]);
  return commitAll(root, "fixture");
}

export function commitAll(root: string, message: string): string {
  gitIn(root, ["add", "-A"]);
  gitIn(root, ["commit", "-q", "--allow-empty", "-m", message]);
  return gitIn(root, ["rev-parse", "HEAD"]).trim();
}
