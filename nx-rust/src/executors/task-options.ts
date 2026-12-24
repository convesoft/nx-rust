import type { Task } from "@nx/devkit";
import { isDeepStrictEqual } from "node:util";
import type { InferredTargetName } from "../graph/targets";
import { type CargoTargetOptions, pluginOptions, targetTakes } from "./command";
import { parseAsNx } from "./nx-command";
import { SplitError, splitWords } from "./split-words";

export interface ExecutorOptions {
  name: string;
  shortName: string;
  declared: ReadonlySet<string>;
}

export interface OptionSubject {
  task: string;
  target: InferredTargetName;
  executor: ExecutorOptions;
  options: Readonly<Record<string, unknown>>;
  configured: Readonly<Record<string, unknown>>;
  graphTask: Task | undefined;
  record: readonly string[] | undefined;
  workspaceRoot?: string;
}

export interface TaskOptions {
  options: CargoTargetOptions;
  binaryArguments: string[];
  warnings: string[];
}

export class OptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OptionError";
  }
}

// @mara implements REQ-UNKNOWN-OPTIONS
export function taskOptions(subject: OptionSubject): TaskOptions {
  const { executor, target } = subject;
  const options: Record<string, unknown> = { ...subject.options };
  let forwarded: string[] = [];
  if (target === "run") {
    const found = forwardedArguments(subject);
    if (found !== undefined) {
      forwarded = found.words;
      // Restore configured values for declared options parsed from `--` args; drop the rest.
      for (const name of found.optionNames) {
        if (executor.declared.has(name) && name in subject.configured) {
          options[name] = subject.configured[name];
        } else {
          delete options[name];
        }
      }
    }
  }
  const taken: Record<string, unknown> = {};
  const warnings: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    const declared = executor.declared.has(name);
    if (declared && targetTakes(target, name)) {
      taken[name] = value;
    } else if (pluginOptions.has(name) && !passedOnCommandLine(subject, name, value)) {
      // A task that forwards its options passes on what the plugin gave it.
      continue;
    } else {
      warnings.push(ignoredOptionLine(subject, name, value, declared ? "not-taken" : "unknown"));
    }
  }
  const binaryArguments =
    target === "run" ? [...argsWords(subject.task, taken.args), ...forwarded] : [];
  return { options: taken as CargoTargetOptions, binaryArguments, warnings };
}

export type IgnoredBecause = "unknown" | "not-taken";

export function ignoredOptionLine(
  subject: OptionSubject,
  name: string,
  value: unknown,
  because: IgnoredBecause,
): string {
  const { task, executor } = subject;
  const words = name === "_" && Array.isArray(value);
  const option = words
    ? `the positional arguments ${JSON.stringify(value.map(String))} (option \`_\`)`
    : `option \`${name}\``;
  const reason =
    because === "unknown"
      ? `which the ${executor.shortName} executor does not know`
      : "which this target does not take";
  if (passedOnCommandLine(subject, name, value)) {
    const remedy = commandLineRemedy(subject.target, words ? "words" : because);
    return because === "unknown"
      ? `${task}: ignoring ${option}, passed on the command line. ${remedy}`
      : `${task}: ignoring ${option}, ${reason}, passed on the command line. ${remedy}`;
  }
  return [
    `${task}: ignoring ${option}, ${reason}.`,
    `It comes from the workspace's configuration: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry.`,
    `If it is a \`targetDefaults\` entry in nx.json, add a \`filter\` to it or add an empty entry keyed by "${executor.name}".`,
  ].join(" ");
}

function commandLineRemedy(target: InferredTargetName, what: IgnoredBecause | "words"): string {
  switch (what) {
    case "words":
      return target === "run"
        ? "Remove them, or pass them to the binary after `--` or with `--args`."
        : "Remove them.";
    case "not-taken":
      return "Remove it.";
    case "unknown":
      return target === "run"
        ? "Remove it or check its spelling, or pass it to the binary after `--` or with `--args`."
        : "Remove it, or check its spelling.";
  }
}

// Requires overrides, `__overrides_unparsed__`, and the recorded `nx` argv to agree.
export function passedOnCommandLine(subject: OptionSubject, name: string, value: unknown): boolean {
  const { graphTask, record } = subject;
  const overrides: Record<string, unknown> | undefined = graphTask?.overrides;
  const unparsed = overrides?.__overrides_unparsed__;
  if (overrides === undefined || !isWordList(unparsed) || record === undefined) {
    return false;
  }
  const [before, after] = splitAtDoubleDash(unparsed);
  if (name === "_") {
    const positionals = [...before.filter((word) => !word.startsWith("-")), ...after];
    return (
      isDeepStrictEqual(overrides._, value) &&
      isDeepStrictEqual(parseAsNx(unparsed, subject.workspaceRoot)._, value) &&
      positionals.every((word) => record.includes(word))
    );
  }
  return Object.keys(overrides)
    .filter(
      (key) => key === name || (subject.executor.declared.has(name) && nxCamelCase(key) === name),
    )
    .some((key) => {
      if (!isDeepStrictEqual(overrides[key], value)) return false;
      const flag = before.find((word) => isFlagFor(word, key));
      return flag !== undefined && record.includes(flag);
    });
}

// @mara implements REQ-INFERRED-TARGETS
export function forwardedArguments(
  subject: OptionSubject,
): { words: string[]; optionNames: string[] } | undefined {
  const { record, graphTask, executor } = subject;
  const separator = record?.indexOf("--") ?? -1;
  if (record === undefined || separator === -1) return undefined;
  const words = record.slice(separator + 1);
  const unparsed: unknown = graphTask?.overrides?.__overrides_unparsed__;
  if (!isWordList(unparsed) || !isDeepStrictEqual(unparsed, words)) return undefined;
  const optionNames = Object.entries(parseAsNx(words, subject.workspaceRoot)).map(
    ([key, parsed]) => {
      const camel = nxCamelCase(key);
      return { name: executor.declared.has(camel) ? camel : key, parsed };
    },
  );
  const held = optionNames.every(
    ({ name, parsed }) =>
      executor.declared.has(name) || isDeepStrictEqual(subject.options[name], parsed),
  );
  return held ? { words, optionNames: optionNames.map(({ name }) => name) } : undefined;
}

function argsWords(task: string, args: unknown): string[] {
  if (typeof args !== "string") return [];
  try {
    return splitWords(args);
  } catch (error) {
    if (!(error instanceof SplitError)) throw error;
    const problem =
      error.problem === "unterminated-quote"
        ? "has a quote that is not closed. Close it, or put a backslash before a quote that is part of an argument."
        : "ends in a backslash, which escapes nothing. Remove it, or write two backslashes for one.";
    throw new OptionError(
      `${task}: the value of the \`args\` option, ${JSON.stringify(args)}, ${problem} The binary did not start.`,
    );
  }
}

function isFlagFor(word: string, key: string): boolean {
  return (
    word === `--${key}` ||
    word.startsWith(`--${key}=`) ||
    word === `--no-${key}` ||
    (key.length === 1 && word === `-${key}`)
  );
}

function splitAtDoubleDash(words: readonly string[]): [readonly string[], readonly string[]] {
  const end = words.indexOf("--");
  return end === -1 ? [words, []] : [words.slice(0, end), words.slice(end + 1)];
}

function isWordList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((word) => typeof word === "string");
}

// Mirrors `camelCase` in `utils/params.js` of `nx` 24.
function nxCamelCase(name: string): string {
  return name.indexOf("-") > 1
    ? name.toLowerCase().replace(/-(.)/g, (_match, letter: string) => letter.toUpperCase())
    : name;
}
