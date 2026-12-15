import { isAbsolute, relative } from "node:path";
import { formatList } from "../common";
import { buildSettings } from "./build-settings";

export type PickedTriples =
  | { kind: "none" }
  | ({ kind: "triples"; triples: string[] } & TripleSources)
  | ({ kind: "unnamed"; value: string; reason: string } & TripleSources);

export interface TripleSources {
  files: string[];
  fromEnv: boolean;
}

interface TripleSetting {
  file: string;
  value: string | string[] | undefined;
  included: boolean;
}

type Configured =
  | { kind: "none" }
  | { kind: "one"; value: string; file: string }
  | { kind: "list"; values: string[]; files: string[] }
  | { kind: "invalid"; files: string[]; reason: string };

/**
 * Resolves `build.target` + `CARGO_BUILD_TARGET` without `--target`.
 * Returns `unnamed` if Cargo 1.91 (ignoring `include`) and later versions disagree.
 */
// @mara implements REQ-CACHE-OUTPUTS
export function pickedTriples(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  host?: string,
): PickedTriples {
  const settings: TripleSetting[] = buildSettings(workspaceRoot, env, "target").map(
    ({ file, value, included }) => ({ file, value: tripleValue(value), included }),
  );
  const variable = env.CARGO_BUILD_TARGET;
  const applied = pick(merge(settings, true), variable, host);
  const ignored = pick(merge(settings, false), variable, host);
  if (samePick(applied, ignored)) {
    return applied;
  }
  const files = [...new Set(settings.map((setting) => setting.file))];
  return {
    kind: "unnamed",
    value: describeValue(applied),
    reason:
      "a file that include adds sets build.target, which cargo 1.91 ignores and later versions apply, so the triple depends on the Cargo version",
    files,
    fromEnv: applied.kind !== "none" && applied.fromEnv,
  };
}

export function configuredTriples(workspaceRoot: string, env: NodeJS.ProcessEnv): PickedTriples {
  const rest = { ...env };
  delete rest.CARGO_BUILD_TARGET;
  return pickedTriples(workspaceRoot, rest);
}

/** Checkout-independent text representation of a pick for runtime inputs and metadata. */
export function pickText(picked: PickedTriples): string {
  switch (picked.kind) {
    case "none":
      return "none";
    case "triples":
      return ["triples", ...[...new Set(picked.triples)].sort()].join(" ");
    case "unnamed":
      return `unnamed ${JSON.stringify(picked.value)}: ${picked.reason}`;
  }
}

export function samePick(a: PickedTriples, b: PickedTriples): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "triples" && b.kind === "triples") {
    const left = new Set(a.triples);
    const right = new Set(b.triples);
    return left.size === right.size && [...left].every((triple) => right.has(triple));
  }
  if (a.kind === "unnamed" && b.kind === "unnamed") {
    return a.value === b.value;
  }
  return true;
}

export function tripleSource(sources: TripleSources, repositoryRoot: string): string {
  const files = sources.files.map((file) => {
    const shown = relative(repositoryRoot, file);
    return shown === "" || shown.startsWith("..") || isAbsolute(shown) ? file : shown;
  });
  return [
    ...(files.length > 0 ? [`build.target in ${files.join(" and ")}`] : []),
    ...(sources.fromEnv ? ["CARGO_BUILD_TARGET"] : []),
  ].join(" and ");
}

export function unnamedTripleProblem(
  picked: Extract<PickedTriples, { kind: "unnamed" }>,
  repositoryRoot: string,
): string {
  return `${tripleSource(picked, repositoryRoot)} picks the target triple ${JSON.stringify(picked.value)}, whose folder @convesoft/nx-rust cannot name: ${picked.reason}`;
}

export function describeTriples(picked: PickedTriples): string {
  switch (picked.kind) {
    case "none":
      return "no triple";
    case "triples":
      return picked.triples.length === 0
        ? "no triple, from an empty list"
        : `the ${picked.triples.length === 1 ? "triple" : "triples"} ${formatList(picked.triples)}`;
    case "unnamed":
      return `the triple ${JSON.stringify(picked.value)}`;
  }
}

export function describeFolders(picked: PickedTriples): string {
  switch (picked.kind) {
    case "none":
      return "the artifact directory itself, for no triple";
    case "triples":
      return picked.triples.length === 0
        ? "no folder, for an empty list of triples"
        : `the ${picked.triples.length === 1 ? "folder of the triple" : "folders of the triples"} ${formatList(picked.triples)}`;
    case "unnamed":
      return "no folder";
  }
}

function tripleValue(value: unknown): string | string[] | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value as string[];
  }
  return undefined;
}

function merge(all: readonly TripleSetting[], applyIncludes: boolean): Configured {
  const settings = all.filter((setting) => applyIncludes || !setting.included);
  if (settings.length === 0) {
    return { kind: "none" };
  }
  const files = settings.map((setting) => setting.file);
  if (settings.some((setting) => setting.value === undefined)) {
    return { kind: "invalid", files, reason: "cargo accepts only a string or a list of strings" };
  }
  const strings = settings.filter((setting) => typeof setting.value === "string");
  const lists = settings.filter((setting) => Array.isArray(setting.value));
  if (strings.length > 0 && lists.length > 0) {
    return { kind: "invalid", files, reason: "cargo cannot merge a string with a list" };
  }
  if (strings.length > 0) {
    const [winner] = strings;
    return { kind: "one", value: winner.value as string, file: winner.file };
  }
  return {
    kind: "list",
    values: [...lists].reverse().flatMap((setting) => setting.value as string[]),
    files: [...new Set(files)],
  };
}

function pick(
  configured: Configured,
  variable: string | undefined,
  host: string | undefined,
): PickedTriples {
  const fromEnv = variable !== undefined;
  let triples: string[];
  let files: string[];
  switch (configured.kind) {
    case "invalid":
      return {
        kind: "unnamed",
        value: "build.target",
        reason: configured.reason,
        files: configured.files,
        fromEnv: false,
      };
    case "list":
      triples = [...configured.values, ...(variable ?? "").split(/\s+/).filter(Boolean)];
      files = configured.files;
      break;
    case "one":
      triples = [variable ?? configured.value];
      files = fromEnv ? [] : [configured.file];
      break;
    case "none":
      if (variable === undefined) {
        return { kind: "none" };
      }
      triples = [variable];
      files = [];
      break;
  }
  if (host !== undefined) {
    triples = triples.map((triple) => (triple === "host-tuple" ? host : triple));
  }
  for (const triple of triples) {
    const reason = unnamedReason(triple);
    if (reason !== undefined) {
      return { kind: "unnamed", value: triple, reason, files, fromEnv };
    }
  }
  return { kind: "triples", triples: [...new Set(triples)], files, fromEnv };
}

/** Rejects `targetTriple` values whose output directory differs from the literal string (`host-tuple`, `*.json`). */
export function optionTripleReason(triple: string): string | undefined {
  return triple === "host-tuple" || triple.endsWith(".json") ? unnamedReason(triple) : undefined;
}

function unnamedReason(triple: string): string | undefined {
  if (triple === "") {
    return "cargo rejects an empty triple";
  }
  if (triple === "host-tuple") {
    return "cargo replaces it with the host's triple";
  }
  if (triple.endsWith(".json")) {
    return "it names a target specification file";
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(triple)) {
    return "it is no triple name";
  }
  return undefined;
}

function describeValue(picked: PickedTriples): string {
  switch (picked.kind) {
    case "none":
      return "";
    case "triples":
      return picked.triples.join(" ");
    case "unnamed":
      return picked.value;
  }
}
