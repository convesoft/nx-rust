import { isDeepStrictEqual } from "node:util";
import { type ConfiguredRunner, configuredRunner } from "../cargo/configured-runner";
import { hostTriple } from "../cargo/host-triple";
import { pickedTriples } from "../cargo/target-triples";
import { compareText } from "../common";
import { wasmTriple } from "../graph/wasm";
import { cargoArguments, selectedTestTarget, selectsWorkspace } from "./command";
import type { PreparedTask } from "./task";

export const groupsShareCommands = true;

// Groups tasks whose cargo command differs only in crate selection, with identical cwd and env.
// @mara implements REQ-BATCHING
// @mara implements REQ-UNKNOWN-OPTIONS
export function formGroups<T extends PreparedTask>(
  tasks: readonly T[],
  shareCommands: boolean = groupsShareCommands,
): T[][] {
  if (!shareCommands) {
    return tasks.map((task) => [task]);
  }
  const groups: { key: GroupKey; tasks: T[] }[] = [];
  for (const task of tasks) {
    const key = groupKey(task);
    const group = key.shares
      ? groups.find((entry) => entry.key.shares && sameKey(entry.key, key))
      : undefined;
    if (group === undefined) {
      groups.push({ key, tasks: [task] });
    } else {
      group.tasks.push(task);
    }
  }
  return groups.map((group) => group.tasks);
}

interface GroupKey {
  shares: boolean;
  /** Separate `build` from `napi-build`/`wasm-build` despite matching base cargo args. */
  target?: string;
  cwd: string;
  command: string[];
  env: NodeJS.ProcessEnv;
}

// Tasks with per-crate feature sets or `--test <name>` never share a group (cargo only
// fails `--test <name>` if no selected crate has that target).
function groupKey(task: PreparedTask): GroupKey {
  if (
    task.crate === undefined ||
    (task.ownFeatureSet === true && selectsWorkspace(task.target)) ||
    selectedTestTarget(task.target, task.options) !== undefined
  ) {
    return { shares: false, cwd: task.cwd, command: [], env: task.env };
  }
  return {
    shares: true,
    target: task.target,
    cwd: task.cwd,
    command: cargoArguments(
      {
        target: task.target,
        crates: [{ name: "\0", spec: "\0" }],
        locked: task.locked,
        binaryArguments: task.binaryArguments,
        ...(task.testRunner === undefined ? {} : { testRunner: task.testRunner }),
      },
      task.options,
    ),
    env: task.env,
  };
}

function sameKey(a: GroupKey, b: GroupKey): boolean {
  return (
    a.cwd === b.cwd &&
    a.target === b.target &&
    isDeepStrictEqual(a.command, b.command) &&
    isDeepStrictEqual(definedEntries(a.env), definedEntries(b.env))
  );
}

function definedEntries(env: NodeJS.ProcessEnv): [string, string][] {
  return Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => compareText(a, b));
}

export type GroupSelection =
  | { kind: "workspace"; host?: string }
  | { kind: "alone"; note?: string }
  | { kind: "crates" };

export interface PlannedGroup<T extends PreparedTask> {
  tasks: T[];
  selection: GroupSelection;
}

// Chooses `--workspace`, `-p` batch, or single-crate selection per group based on unification strategy.
// @mara implements REQ-STABLE-FEATURES
// @mara implements REQ-TEST-RUNNER
export function planGroups<T extends PreparedTask>(
  groups: readonly T[][],
  shareCommands: boolean = groupsShareCommands,
): PlannedGroup<T>[] {
  const hosts = new Map<string, string | undefined>();
  const host = (task: PreparedTask): string | undefined => {
    const key = JSON.stringify([task.cwd, definedEntries(task.env)]);
    if (!hosts.has(key)) {
      hosts.set(key, hostTriple(task.cwd, task.env));
    }
    return hosts.get(key);
  };
  return groups.flatMap((tasks): PlannedGroup<T>[] => {
    const [first] = tasks;
    if (first === undefined) return [];
    const selection = shareCommands
      ? groupSelection(first, () => host(first))
      : { kind: "alone" as const };
    return selection.kind === "alone"
      ? tasks.map((task) => ({
          tasks: [task],
          selection:
            selection.note === undefined
              ? { kind: "alone" }
              : { kind: "alone", note: noteFor(task, selection.note) },
        }))
      : [{ tasks: [...tasks], selection }];
  });
}

function noteFor(task: PreparedTask, note: string): string {
  return `${task.task}: ${note.split("{crate}").join(task.crate ?? "")}`;
}

// Under `cargo` workspace unification, `--features` is still scoped to selected crates; other flags share.
function cargoSelection(task: PreparedTask): GroupSelection {
  return (task.options.features ?? []).length > 0 ? { kind: "alone" } : { kind: "crates" };
}

// Under `hakari`, feature flags or triples (including host for build scripts/proc macros)
// outside `hakariPlatforms` must run alone.
function hakariSelection(
  task: PreparedTask,
  picked: { kind: "none" } | { kind: "triples"; triples: readonly string[] } | { kind: "unnamed" },
  host: () => string | undefined,
): GroupSelection {
  const { features, allFeatures, noDefaultFeatures } = task.options;
  if (
    (features ?? []).length > 0 ||
    allFeatures === true ||
    noDefaultFeatures === true ||
    picked.kind === "unnamed"
  ) {
    return { kind: "alone" };
  }
  const platforms = new Set(task.hakariPlatforms ?? []);
  const triples = [...(picked.kind === "triples" ? picked.triples : []), host()];
  return triples.every((entry) => entry !== undefined && platforms.has(entry))
    ? { kind: "crates" }
    : { kind: "alone" };
}

export function groupSelection(task: PreparedTask, host: () => string | undefined): GroupSelection {
  if (task.crate === undefined || !selectsWorkspace(task.target)) {
    return { kind: "crates" };
  }
  if (task.ownFeatureSet === true || selectedTestTarget(task.target, task.options) !== undefined) {
    return { kind: "alone" };
  }
  const option = task.target === "wasm-build" ? wasmTriple : task.options.targetTriple;
  const picked =
    typeof option === "string" && option !== ""
      ? { kind: "triples" as const, triples: [option] }
      : pickedTriples(task.cwd, task.env);
  switch (task.featureUnification ?? "workspace-build") {
    case "cargo":
      return cargoSelection(task);
    case "hakari":
      return hakariSelection(task, picked, host);
    case "workspace-build":
      break;
  }
  if (picked.kind === "unnamed") return { kind: "alone" };
  if (picked.kind === "triples" && picked.triples.length > 0) {
    const triple = host();
    if (triple === undefined || picked.triples.some((t) => t !== triple)) {
      return { kind: "alone" };
    }
  }
  // nextest does not use the plugin's selecting runner, so configured host runners apply directly.
  if (task.target !== "test" || task.testRunner === "nextest") {
    return { kind: "workspace" };
  }
  const triple = host();
  if (triple === undefined) {
    return {
      kind: "alone",
      note: "this task runs the tests of {crate} in cargo commands of its own, because `rustc -vV` names no host triple in the workspace root, which @convesoft/nx-rust needs to pass its selecting runner to cargo.",
    };
  }
  const runner: ConfiguredRunner | undefined = configuredRunner(task.cwd, task.env, triple);
  if (runner !== undefined) {
    return {
      kind: "alone",
      note: `this task runs the tests of {crate} in a cargo command of its own, without @convesoft/nx-rust's selecting runner, because a runner for the host ${triple} is or may be configured: ${runner.source} ${runner.detail}. Your runner then applies as in a plain \`cargo test -p {crate}\`, and the tests of the crates in this run do not share a cargo command.`,
    };
  }
  return { kind: "workspace", host: triple };
}
