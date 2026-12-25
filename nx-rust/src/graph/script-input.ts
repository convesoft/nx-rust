import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { shellQuote } from "./artifact-kinds";
import { commandIdVariable } from "./lockfile-task";
import type { InferredTargetName } from "./targets";

export const inputRecordRoot = ".nx/workspace-data/nx-rust/inputs";

// Nx hashes stdout and stderr even if sh dies before running the command.
// Write a nonempty trailer before recording completion, including for probes
// such as Clippy's that legitimately produce no output. Save the path before cd.
export const inputAssignment = "nx_rust_input=";
const recordPrefix = `${inputAssignment}"$PWD/${inputRecordRoot}/$${commandIdVariable}/`;
const recordSuffix = `; printf '%s\\n' 'nx-rust input complete' >&2 && if [ -n "$${commandIdVariable}" ]; then printf x >> "$nx_rust_input"; fi`;

const installation = { node: process.execPath, plugin: join(__dirname, "..", "..") };

// Nx combines the hashes of runtime inputs in the order of their commands. The
// record's key comes first in the command, so it leaves out where Node and the
// plugin are installed: another checkout must get the same order.
// @mara implements ADR-DECLARED-INPUTS
// @mara implements REQ-TOOLCHAIN-KEY
export function recordedInput(
  root: string,
  target: InferredTargetName,
  command: string,
  { node, plugin }: typeof installation = installation,
): string {
  const quoted = (path: string) => shellQuote(path).slice(0, -1);
  const shared = command
    .split(quoted(`${plugin}${sep}`))
    .join("'plugin/")
    .split(shellQuote(node))
    .join("'node'");
  const key = createHash("sha256")
    .update(JSON.stringify([root, target, shared]))
    .digest("hex");
  return `${recordPrefix}${key}"; ${command}${recordSuffix}`;
}

/** Recover the shared command for diagnostics and baseline comparisons without writing a record. */
export function recordedProbe(runtime: string): { key: string; command: string } | undefined {
  if (!runtime.startsWith(recordPrefix) || !runtime.endsWith(recordSuffix)) return undefined;
  const body = runtime.slice(recordPrefix.length, -recordSuffix.length);
  const match = /^([a-f0-9]{64})"; /.exec(body);
  return match ? { key: match[1], command: body.slice(match[0].length) } : undefined;
}

export const failedInputLine = "@convesoft/nx-rust: this runtime input failed";

/** FD for script stderr: defaults to 3 (`/dev/null`) during hashing, set to `2` when re-running for diagnostics. */
export const inputErrorsVariable = "NX_RUST_INPUT_ERRORS";

// Prints a unique value when a runtime probe fails so no cached result matches.
// Falls back from od -> shell read on /dev/urandom -> command id -> Node UUID (PIDs can repeat in fresh namespaces).
export const unrepeatableValue = [
  '{ bytes=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null) && [ "${#bytes}" -eq 48 ] && echo "$bytes" ||',
  "( LC_ALL=C; n=0; i=0;",
  "while [ $i -lt 16 ] && [ $n -lt 64 ]; do n=$((n + 1)); IFS= read -r c </dev/urandom;",
  `while [ -n "$c" ] && [ $i -lt 16 ]; do printf %02x "'$c"; c=\${c#?}; i=$((i + 1)); done; done;`,
  "[ $i -eq 16 ] && echo ) 2>/dev/null ||",
  `if [ -n "$${commandIdVariable}" ]; then echo "$${commandIdVariable}"; else ${shellQuote(process.execPath)} -p 'require("node:crypto").randomUUID()' || exit 1; fi; }`,
].join(" ");

// Runs a plugin Node script with repo-relative arguments (paths stay out of keys since Nx hashes stdout only).
// On failure prints failedInputLine + unrepeatableValue, always exiting 0.
// @mara implements REQ-INPUT-FILES
export function scriptInputCommand(script: string, ...args: string[]): string {
  return [
    `{ ${shellQuote(process.execPath)} ${[script, ...args].map((arg) => shellQuote(arg)).join(" ")} 2>&"\${${inputErrorsVariable}:-3}" || { echo; echo ${shellQuote(failedInputLine)}; ${unrepeatableValue}; }; } 3>/dev/null`,
    "true",
  ].join("; ");
}
