import { existsSync, readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { type PickedTriples, pickedTriples } from "../cargo/target-triples";
import {
  binaryRecordName,
  type BuildRecordSource,
  isWasmTriple,
  libraryRecordNames,
} from "../graph/build-records";

export interface BuildSelection {
  features?: readonly string[];
  allFeatures?: boolean;
  noDefaultFeatures?: boolean;
  profile?: string;
  targetTriple?: string;
}

export interface NamedRecord {
  path: string;
  kind: "library" | "binary";
  target: string;
}

export interface RecordRule {
  target: string;
  paths: string[];
}

export function profileFolder(profile: string | undefined): string {
  if (!profile || profile === "dev" || profile === "test") return "debug";
  return profile === "release" || profile === "bench" ? "release" : profile;
}

/**
 * Resolve enabled crate features transitively. Platform-limited optional deps are omitted from
 * `optionalDependencies` so platform-gated binaries are not assumed built.
 */
export function enabledFeatures(
  packageName: string,
  table: Readonly<Record<string, readonly string[]>>,
  selection: BuildSelection,
  optionalDependencies: readonly string[] = [],
): Set<string> {
  const features = new Map(Object.entries(table));
  const optional = new Set(optionalDependencies);
  const queue = selection.allFeatures
    ? [...features.keys()]
    : selection.noDefaultFeatures
      ? []
      : ["default"];
  const own = `${packageName}/`;
  for (const entry of (selection.features ?? []).flatMap((v) => v.split(/[\s,]+/))) {
    queue.push(entry.startsWith(own) ? entry.slice(own.length) : entry);
  }
  const enabled = new Set<string>();
  while (queue.length > 0) {
    // `dep:<name>` and weak `<dep>?/<feature>` enable no crate feature; `<opt-dep>/<feature>` enables its implicit feature.
    const entry = queue.pop() as string;
    const slash = entry.indexOf("/");
    const feature =
      !entry || entry.startsWith("dep:")
        ? undefined
        : slash === -1
          ? entry
          : optional.has(entry.slice(0, slash))
            ? entry.slice(0, slash)
            : undefined;
    const enables = feature === undefined ? undefined : features.get(feature);
    if (feature === undefined || enables === undefined || enabled.has(feature)) continue;
    enabled.add(feature);
    queue.push(...enables);
  }
  return enabled;
}

export function callTriples(
  selection: BuildSelection,
  env: Readonly<Record<string, string | undefined>>,
  workspaceRoot: string,
  host?: string,
): PickedTriples {
  const triple = selection.targetTriple;
  return typeof triple === "string" && triple !== ""
    ? {
        kind: "triples",
        triples: [triple === "host-tuple" && host !== undefined ? host : triple],
        files: [],
        fromEnv: false,
      }
    : pickedTriples(workspaceRoot, env, host);
}

/** Derive the `.d` record paths Cargo exports for a build, omitting ambiguous or shared names. */
// @mara implements REQ-BUILD-INPUT-CHECK
export function nameRecords(
  source: BuildRecordSource,
  packageName: string,
  selection: BuildSelection,
  env: Readonly<Record<string, string | undefined>>,
  artifactDirectory: string,
  workspaceRoot: string,
): NamedRecord[] {
  const profile = profileFolder(selection.profile);
  const picked = callTriples(selection, env, workspaceRoot);
  if (picked.kind === "triples" && picked.triples.length === 0) return [];
  const hostFolder = join(artifactDirectory, profile);
  const tripleFolders: { folder: string; triple?: string }[] =
    picked.kind === "triples"
      ? picked.triples.map((triple) => ({
          folder: join(
            artifactDirectory,
            extname(triple) === ".json" ? basename(triple, ".json") : triple,
            profile,
          ),
          triple,
        }))
      : [{ folder: hostFolder }];
  const native = new Set(source.shared);
  const wasm = new Set(source.sharedWasm ?? source.shared);
  const records: NamedRecord[] = [];
  const add = (
    kind: NamedRecord["kind"],
    target: string,
    names: (triple: string | undefined) => string[],
    followsTriple: boolean,
  ) => {
    for (const { folder, triple } of followsTriple ? tripleFolders : [{ folder: hostFolder }]) {
      const shared = isWasmTriple(triple) ? wasm : native;
      for (const name of names(triple)) {
        if (
          shared.has(name) ||
          (followsTriple &&
            picked.kind === "unnamed" &&
            inAnyTripleFolder(artifactDirectory, profile, name))
        ) {
          continue;
        }
        records.push({ path: join(folder, name), kind, target });
      }
    }
  };
  if (source.library !== undefined) {
    // Proc-macro records stay in the host profile folder regardless of `--target`.
    const { name, procMacro, crateTypes } = source.library;
    add("library", name, (triple) => libraryRecordNames(name, crateTypes, triple), !procMacro);
  }
  const enabled = enabledFeatures(
    packageName,
    source.features,
    selection,
    source.optionalDependencies ?? [],
  );
  for (const binary of source.binaries) {
    if (binary.requiredFeatures.every((feature) => enabled.has(feature))) {
      add("binary", binary.name, () => [binaryRecordName(binary.name)], true);
    }
  }
  return records;
}

/** Parse Makefile-syntax `.d` rules (`<target>: <path>...`), unescaping Cargo's `\ ` spaces only. */
export function parseRecord(text: string): RecordRule[] {
  return text.split(/\r?\n/).flatMap((line) => {
    if (line.trimStart().startsWith("#")) return [];
    const words = splitMakeWords(line);
    return words.findIndex((word) => word.endsWith(":")) === 0
      ? [{ target: words[0].slice(0, -1), paths: words.slice(1) }]
      : [];
  });
}

function splitMakeWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && line[i + 1] === " ") {
      word += " ";
      i++;
    } else if (c === " " || c === "\t") {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word !== "") words.push(word);
  return words;
}

function inAnyTripleFolder(artifactDirectory: string, profile: string, name: string): boolean {
  try {
    return readdirSync(artifactDirectory).some((entry) =>
      existsSync(join(artifactDirectory, entry, profile, name)),
    );
  } catch {
    return false;
  }
}
