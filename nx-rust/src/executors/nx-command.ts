import type {
  PostTasksExecutionContext,
  PreTasksExecutionContext,
  ProjectGraph,
  TargetConfiguration,
} from "@nx/devkit";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord, pushMap } from "../common";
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
import { inputRecordRoot } from "../graph/script-input";
import { isGlobPattern } from "../graph/target-defaults-layers";
import { cargoExecutor, cargoOutputsExecutor } from "../graph/targets";
import { testModeRecordRoot } from "./test-mode";

export const nxCommandVariable = "NX_RUST_NX_COMMAND";

// Linux rejects a single environment variable > 128 KiB; leave oversized records empty.
export const maxRecordBytes = 64 * 1024;

// Always populates all three variables so daemon/worker processes never leak values from prior runs.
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

export function commandIdOf(env: NodeJS.ProcessEnv): string {
  return (env[commandIdVariable] ?? "").replace(/[^A-Za-z0-9-]/g, "");
}

function commandIdPrefix(id: string): string {
  return `${id.replace(/[^A-Za-z0-9]/g, "")}-`;
}

export function excludesTaskDependencies(argv: readonly string[], workspaceRoot?: string): boolean {
  const parsed = loadNxYargsParser(workspaceRoot)([...argv], {
    boolean: ["excludeTaskDependencies"],
    configuration: { "populate--": true },
  });
  return parsed.excludeTaskDependencies === true;
}

// Nx 24 rehashes a deferred task after its batch if a producer in the batch missed.
// Disable batching up front so the checked hash matches the stored hash; runBatch re-checks the actual graph.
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
      pushMap(targets, name, { project, target });
    }
  }
  const possible = new Set(args.flatMap((word) => word.split(/[:,=]/)));
  const devkit = loadDevkitInternals(workspaceRoot, [
    "expandDependencyConfigSyntaxSugar",
    "findMatchingTargetNames",
  ]);
  for (const name of possible) {
    for (const { project, target } of targets.get(name) ?? []) {
      for (const entry of target.dependsOn ?? []) {
        const dependency = devkit.expandDependencyConfigSyntaxSugar(entry, graph, project);
        if (!isRecord(dependency) || typeof dependency.target !== "string") continue;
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

// Assigns (never deletes) env vars so Nx propagates them from daemon/plugin workers to tasks.
// @mara implements REQ-UNKNOWN-OPTIONS
export function preTasksExecution(_options: unknown, context: PreTasksExecutionContext): void {
  const records = commandRecords(context.argv ?? [], context.id ?? "", context.workspaceRoot);
  if (hasBatchDependency(context)) process.env.NX_BATCH_MODE = "false";
  mkdirSync(join(context.workspaceRoot, inputRecordRoot, records[commandIdVariable]), {
    recursive: true,
  });
  Object.assign(process.env, records);
}

// Best-effort cleanup of per-command digest copies and stale (>24h) probe/mode records.
export function postTasksExecution(_options: unknown, context: PostTasksExecutionContext): void {
  const prefix = commandIdPrefix(context.id ?? "");
  if (prefix === "-") return;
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

function removeQuietly(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // Cleanup never fails the command; stale folders are reaped later.
  }
}

function modifiedBefore(path: string, time: number): boolean {
  try {
    return statSync(path).mtimeMs < time;
  } catch {
    return false;
  }
}

function entries(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

export function recordedNxCommand(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const value = env[nxCommandVariable];
  if (value === undefined || value === "") return undefined;
  try {
    const argv: unknown = JSON.parse(value);
    return Array.isArray(argv) && argv.every((word) => typeof word === "string") ? argv : undefined;
  } catch {
    return undefined;
  }
}

export type ParsedOverrides = Record<string, unknown> & { _?: unknown[] };

// Matches Nx 24 `createOverrides` (`utils/command-line-utils.js`).
export function parseAsNx(args: readonly string[], workspaceRoot?: string): ParsedOverrides {
  const parsed: ParsedOverrides = loadNxYargsParser(workspaceRoot)([...args], {
    configuration: { "camel-case-expansion": false, "dot-notation": true },
  });
  if (parsed._ === undefined || parsed._.length === 0) {
    delete parsed._;
  }
  return parsed;
}
