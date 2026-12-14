import type {
  PostTasksExecutionContext,
  PreTasksExecutionContext,
  ProjectGraph,
  TargetConfiguration,
} from "@nx/devkit";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  loadDevkitInternals,
  loadNxYargsParser,
  loadReadCachedProjectGraph,
} from "../compatibility/nx-bridge";
import {
  commandIdVariable,
  commandsFolderName,
  digestRoot,
  runIdVariable,
} from "../graph/lockfile-task";
import { isGlobPattern } from "../graph/target-defaults-layers";
import { cargoExecutor, cargoOutputsExecutor } from "../graph/targets";
import { inputRecordRoot } from "../graph/script-input";
import { testModeRecordRoot } from "./test-mode";

/**
 * The variable in which the plugin's `preTasksExecution` hook records the
 * arguments of the `nx` command for the command's tasks, as a JSON list of
 * strings.
 */
export const nxCommandVariable = "NX_RUST_NX_COMMAND";

/**
 * The longest record, in bytes. Linux refuses to start a process with an
 * environment variable longer than 128 KiB, so a longer record would fail
 * every task of the command; it is left empty instead, which counts as no
 * record.
 */
export const maxRecordBytes = 64 * 1024;

/**
 * The variables that the hook sets for the tasks of a command, each computed
 * from the command's arguments as Nx gives them to the hook: `process.argv`
 * of the `nx` process, `--` included.
 *
 * Every variable here is set on every command, so that a value left in the
 * environment by an earlier command, such as in the Nx daemon, which runs the
 * hook in its own process, never reaches a task:
 *
 * - `NX_RUST_NX_COMMAND`, the arguments as a JSON list;
 * - `NX_RUST_RUN_ID`, a value that no other run has when the command excludes
 *   task dependencies, and the empty string otherwise. Every cached target
 *   that depends on the lockfile task hashes it, so that such a run, which
 *   runs no lockfile task, runs those tasks and stores nothing that is
 *   restored again, while a normal run keeps its keys;
 * - `NX_RUST_COMMAND_ID`, an id of the command's own, under which its
 *   lockfile tasks keep a private copy of their digests for the check after
 *   cargo's call. It starts with the
 *   id that Nx gives the command's hooks, so that
 *   {@link postTasksExecution} finds the copies, and ends with a random
 *   value, because Nx makes that id from the arguments and the millisecond.
 *   No target names it as an input.
 *
 * @param commandId The `id` that Nx gives the command's hooks.
 */
// @mara implements REQ-EXTERNAL-DEPS
export function commandRecords(
  argv: readonly string[],
  commandId = "",
  workspaceRoot?: string,
): Record<string, string> {
  const record = JSON.stringify(argv);
  return {
    [nxCommandVariable]: Buffer.byteLength(record) <= maxRecordBytes ? record : "",
    [runIdVariable]: excludesTaskDependencies(argv, workspaceRoot) ? randomUUID() : "",
    [commandIdVariable]: `${commandIdPrefix(commandId)}${randomUUID()}`,
  };
}

/** The start of the {@link commandIdVariable} of the command whose hooks get `id`. */
function commandIdPrefix(id: string): string {
  return `${id.replace(/[^A-Za-z0-9]/g, "")}-`;
}

/**
 * Whether the arguments of an `nx` command exclude task dependencies, as
 * Nx reads its boolean option `excludeTaskDependencies`: with the
 * `yargs-parser` of the installed `nx` package, which takes
 * `--exclude-task-dependencies`, `--excludeTaskDependencies`, `=true`,
 * `=false` and `--no-exclude-task-dependencies` as Nx does. Words after
 * `--` go to the tasks and do not count.
 */
export function excludesTaskDependencies(argv: readonly string[], workspaceRoot?: string): boolean {
  const parsed = loadNxYargsParser(workspaceRoot)([...argv], {
    boolean: ["excludeTaskDependencies"],
    configuration: { "populate--": true },
  });
  return parsed.excludeTaskDependencies === true;
}

// Nx 24 rehashes a deferred task after its batch if a producer in the
// batch missed. Separate those tasks before scheduling, so the one hash
// the executor checks is also the one Nx stores. The hook sees the project
// graph, not the selected tasks. runBatch checks the actual graph as well.
// @mara implements ADR-DECLARED-INPUTS
function hasBatchDependency({ argv, workspaceRoot }: PreTasksExecutionContext): boolean {
  const args = argv.slice(2, argv.includes("--") ? argv.indexOf("--") : undefined);
  const flags = loadNxYargsParser(workspaceRoot)(args, {
    boolean: ["skipNxCache"],
    configuration: { "populate--": true },
  });
  if (flags.skipNxCache || args.includes("--batch=false")) return false;
  let graph: ProjectGraph;
  try {
    graph = loadReadCachedProjectGraph(workspaceRoot)();
  } catch {
    // NX_CACHE_PROJECT_GRAPH=false can leave us without a graph.
    return false;
  }
  const targets = new Map<string, { project: string; target: TargetConfiguration }[]>();
  for (const { name: project, data } of Object.values(graph.nodes)) {
    for (const [name, target] of Object.entries(data.targets ?? {})) {
      const entries = targets.get(name) ?? [];
      entries.push({ project, target });
      targets.set(name, entries);
    }
  }
  // Match target names across projects and follow dependsOn transitively.
  // This can separate unrelated tasks with the same name in one command.
  const possible = new Set(args.flatMap((word) => word.split(/[:,=]/)));
  const devkit = loadDevkitInternals(workspaceRoot, [
    "expandDependencyConfigSyntaxSugar",
    "findMatchingTargetNames",
  ]);
  for (const name of possible) {
    for (const { project, target } of targets.get(name) ?? []) {
      for (const entry of target.dependsOn ?? []) {
        const dependency = devkit.expandDependencyConfigSyntaxSugar(entry, graph, project);
        if (
          !dependency ||
          typeof dependency !== "object" ||
          !("target" in dependency) ||
          typeof dependency.target !== "string"
        ) {
          continue;
        }
        const names = isGlobPattern(dependency.target)
          ? devkit.findMatchingTargetNames(dependency.target, [...targets.keys()])
          : [dependency.target];
        for (const dep of names) {
          possible.add(dep);
          if (
            target.cache &&
            target.parallelism !== false &&
            (target.executor === cargoExecutor || target.executor === cargoOutputsExecutor) &&
            targets
              .get(dep)
              ?.some(
                ({ target: peer }) =>
                  peer.executor === target.executor && peer.parallelism !== false,
              )
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * The plugin's `preTasksExecution` hook, which Nx calls once per entry of the
 * plugin before a command such as `nx run`, `nx run-many` or `nx affected`
 * runs its tasks.
 *
 * It assigns each of {@link commandRecords} to `process.env`. Nx carries
 * such an assignment to the `nx` process, whose tasks inherit it, also when
 * the hook runs in the daemon or in a plugin worker, where Nx records the
 * assignment and applies it to the `nx` process; a deletion would not be
 * carried. The command's record enters no
 * task's cache key; `NX_RUST_RUN_ID` enters the keys of the targets that
 * depend on the lockfile task. Every task of a command gets the same values.
 */
// @mara implements REQ-UNKNOWN-OPTIONS
export function preTasksExecution(_options: unknown, context: PreTasksExecutionContext): void {
  const records = commandRecords(context.argv ?? [], context.id ?? "", context.workspaceRoot);
  if (hasBatchDependency(context)) process.env.NX_BATCH_MODE = "false";
  mkdirSync(join(context.workspaceRoot, inputRecordRoot, records[commandIdVariable]), {
    recursive: true,
  });
  for (const [name, value] of Object.entries(records)) {
    process.env[name] = value;
  }
}

/**
 * The plugin's `postTasksExecution` hook, which Nx calls once per entry of
 * the plugin after a command has run its tasks, with the `id` that the
 * command's `preTasksExecution` got. It removes the private copies of the
 * digests that the command's lockfile tasks wrote,
 * and the command's test mode and input records with those that stopped commands
 * left more than a day ago. It removes what it can and
 * never fails the command.
 * A command that does not get here, because it was stopped, leaves its
 * copies to the next lockfile task of the workspace, which removes those
 * older than a day.
 */
export function postTasksExecution(_options: unknown, context: PostTasksExecutionContext): void {
  const prefix = commandIdPrefix(context.id ?? "");
  if (prefix === "-") {
    return;
  }
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  for (const recordRoot of [testModeRecordRoot, inputRecordRoot]) {
    const records = join(context.workspaceRoot, recordRoot);
    for (const command of entries(records)) {
      const folder = join(records, command);
      if (command.startsWith(prefix) || modifiedBefore(folder, dayAgo)) {
        removeQuietly(folder);
      }
    }
  }
  const root = join(context.workspaceRoot, digestRoot);
  for (const workspace of entries(root)) {
    const commands = join(root, workspace, commandsFolderName);
    for (const command of entries(commands)) {
      if (command.startsWith(prefix)) {
        removeQuietly(join(commands, command));
      }
    }
  }
}

// Removes a folder where it can: the cleanup never fails the command, and a
// record left in place makes later tasks in affected mode run their full
// suite at worst.
function removeQuietly(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // Left for a later command.
  }
}

// Whether a file or folder was last modified before `time`; not where it is gone.
function modifiedBefore(path: string, time: number): boolean {
  try {
    return statSync(path).mtimeMs < time;
  } catch {
    return false;
  }
}

// The names in a folder, none where it does not exist.
function entries(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * The arguments of the `nx` command that started the task, as the hook
 * recorded them in `env`, or `undefined` when there is no record, when it is
 * empty, or when it is not a JSON list of strings.
 */
export function recordedNxCommand(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const value = env[nxCommandVariable];
  if (value === undefined || value === "") {
    return undefined;
  }
  try {
    const argv: unknown = JSON.parse(value);
    return Array.isArray(argv) && argv.every((word) => typeof word === "string") ? argv : undefined;
  } catch {
    return undefined;
  }
}

/** The options that Nx parses from arguments it hands a task, keyed as Nx keys them. */
export type ParsedOverrides = Record<string, unknown> & { _?: unknown[] };

/**
 * The options that Nx parses from `args` when it hands them to a task as
 * overrides: with the `yargs-parser` that the installed `nx` package uses,
 * configured as Nx configures it there (`createOverrides` in
 * `utils/command-line-utils.js` of `nx` 24), and without `_` when no
 * positional word is left.
 */
export function parseAsNx(args: readonly string[], workspaceRoot?: string): ParsedOverrides {
  const parsed: ParsedOverrides = loadNxYargsParser(workspaceRoot)([...args], {
    configuration: { "camel-case-expansion": false, "dot-notation": true },
  });
  if (parsed._ === undefined || parsed._.length === 0) {
    delete parsed._;
  }
  return parsed;
}
