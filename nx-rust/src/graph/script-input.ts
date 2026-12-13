import { createHash } from "node:crypto";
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

// @mara implements ADR-DECLARED-INPUTS
// @mara implements REQ-TOOLCHAIN-KEY
export function recordedInput(root: string, target: InferredTargetName, command: string): string {
  const key = createHash("sha256")
    .update(JSON.stringify([root, target, command]))
    .digest("hex");
  return `${recordPrefix}${key}"; ${command}${recordSuffix}`;
}

/** Recover the shared command for diagnostics and baseline comparisons, without writing another record. */
export function recordedProbe(runtime: string): { key: string; command: string } | undefined {
  if (!runtime.startsWith(recordPrefix) || !runtime.endsWith(recordSuffix)) return undefined;
  const body = runtime.slice(recordPrefix.length, -recordSuffix.length);
  const match = /^([a-f0-9]{64})"; /.exec(body);
  return match ? { key: match[1], command: body.slice(match[0].length) } : undefined;
}

/**
 * The line that the command of a runtime input running one of the plugin's
 * Node scripts prints, before its random value, where the script cannot run
 * or fails. The executor looks for
 * it when it runs such a command again (`failedInputWarnings`).
 */
export const failedInputLine = "@convesoft/nx-rust: this runtime input failed";

/**
 * The variable that names the file descriptor to which the command of a
 * script input sends the script's standard error: where it is unset, as
 * when Nx hashes a task, descriptor 3, which the command opens on
 * `/dev/null`; and `2`, the command's own standard error, where the
 * executor runs the command again to say why it failed.
 */
export const inputErrorsVariable = "NX_RUST_INPUT_ERRORS";

/**
 * Shell text that prints a value that no other evaluation prints, for a
 * runtime input whose query failed, so that Nx never restores a result
 * stored under that key. It asks
 * `od` for 16 bytes of `/dev/urandom`, and where `od` is missing or fails,
 * as on a `PATH` that leaves it out with the tool whose failure the value
 * covers, it reads them from `/dev/urandom` with the shell's own `read` and
 * prints each as two hexadecimal digits with its own `printf`, in a
 * subshell with `LC_ALL=C`, so that it needs no program besides the shell.
 * Without the device, use the random command id from preTasksExecution.
 * Outside task execution, ask Node for a UUID. Process IDs can repeat in
 * fresh namespaces.
 */
export const unrepeatableValue = [
  '{ bytes=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null) && [ "${#bytes}" -eq 48 ] && echo "$bytes" ||',
  "( LC_ALL=C; n=0; i=0;",
  "while [ $i -lt 16 ] && [ $n -lt 64 ]; do n=$((n + 1)); IFS= read -r c </dev/urandom;",
  `while [ -n "$c" ] && [ $i -lt 16 ]; do printf %02x "'$c"; c=\${c#?}; i=$((i + 1)); done; done;`,
  "[ $i -eq 16 ] && echo ) 2>/dev/null ||",
  `if [ -n "$${commandIdVariable}" ]; then echo "$${commandIdVariable}"; else ${shellQuote(process.execPath)} -p 'require("node:crypto").randomUUID()' || exit 1; fi; }`,
].join(" ");

/**
 * The command of a runtime input that runs one of the plugin's Node scripts
 * in the repository root with `argument`, a folder relative to it: the Node that creates
 * the graph, the script and the folder,
 * by paths that reach no key, since Nx keys a task on what a runtime input
 * prints and not on its command. Where the script cannot run, as for a
 * plugin that Nx loads from its TypeScript source or a Node that is gone, or
 * fails, the command prints {@link failedInputLine} on a line of its own,
 * also after output without a final line break, and then
 * {@link unrepeatableValue}, so that no result stored under the key is ever
 * restored. It always ends with status 0, as Nx keys a task on what a
 * runtime input prints whatever its status.
 * The script's standard error goes where {@link inputErrorsVariable} says.
 */
// @mara implements REQ-INPUT-FILES
export function scriptInputCommand(script: string, argument: string): string {
  return [
    `{ ${shellQuote(process.execPath)} ${shellQuote(script)} ${shellQuote(argument)} 2>&"\${${inputErrorsVariable}:-3}" || { echo; echo ${shellQuote(failedInputLine)}; ${unrepeatableValue}; }; } 3>/dev/null`,
    "true",
  ].join("; ");
}
