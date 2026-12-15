import type { TargetConfiguration } from "@nx/devkit";
import { join, relative } from "node:path";
import type { CargoMetadata, CargoPackage } from "../cargo/metadata";
import { formatList, isRecord } from "../common";
import type { CargoDiscovery, CargoWorkspace } from "./discovery";
import { readLocked, readTargetNames, TargetNames } from "./options";

export type TestRunner = "cargo" | "nextest";
export type FeatureUnification = "hakari" | "cargo" | "workspace-build";
export type ArtifactKind = "napi" | "wasm";
export type MetadataTable =
  | "[package.metadata.nx]"
  | "[workspace.metadata.nx]"
  | "[workspace.metadata.nx.project]";
export interface PluginOptions {
  targetNames: TargetNames;
  locked: boolean;
  testRunner?: TestRunner;
  affectedTests?: boolean;
  featureUnification?: FeatureUnification;
  envInputs: readonly string[];
  runtimeInputs: readonly string[];
}
export interface TargetTable {
  name: string;
  target: TargetConfiguration;
  manifest: string;
  table: MetadataTable;
}
export interface FileInput {
  pattern: string;
  manifest: string;
}
interface InheritedLists {
  tags: readonly string[];
  implicitDependencies: readonly string[];
  envInputs: readonly string[];
  runtimeInputs: readonly string[];
  fileInputs: readonly FileInput[];
}
export interface WorkspaceSettings extends InheritedLists {
  rootManifest: string;
  locked: boolean;
  testRunner: TestRunner;
  affectedTests: boolean;
  // `undefined` defers to workspace default (depends on cargo-hakari config).
  featureUnification?: FeatureUnification;
  namePrefix?: string;
}
export interface ProjectSettings extends InheritedLists {
  workspace: WorkspaceSettings;
  name?: string;
  artifacts?: readonly ArtifactKind[];
  // Workspace target tables precede package target tables.
  targets: readonly TargetTable[];
}

export class GraphSettings {
  constructor(
    readonly options: PluginOptions,
    private readonly workspaces: ReadonlyMap<CargoWorkspace, WorkspaceSettings>,
    private readonly crates: ReadonlyMap<string, ProjectSettings>,
    private readonly workspaceProjects: ReadonlyMap<CargoWorkspace, ProjectSettings>,
  ) {}
  workspace = (w: CargoWorkspace): WorkspaceSettings =>
    found(this.workspaces.get(w), w.rootManifest);
  crate = (pkg: CargoPackage): ProjectSettings =>
    found(this.crates.get(pkg.manifest_path), pkg.manifest_path);
  workspaceProject = (w: CargoWorkspace): ProjectSettings =>
    found(this.workspaceProjects.get(w), w.rootManifest);
}

function found<T>(value: T | undefined, manifest: string): T {
  if (value !== undefined) return value;
  throw new Error(
    `nx-rust read no settings for ${manifest}. Please report this at https://github.com/convesoft/nx-rust/issues.`,
  );
}

const pluginOptionsLabel = "the options of the @convesoft/nx-rust entry";
const testRunners = ["cargo", "nextest"] as const;
const featureUnifications = ["hakari", "cargo", "workspace-build"] as const;
const artifactKinds = ["napi", "wasm"] as const;
const sharedKeys = [
  "tags",
  "targets",
  "implicitDependencies",
  "envInputs",
  "runtimeInputs",
  "fileInputs",
] as const;
const keysOf = {
  plugin: [
    "targetNames",
    "locked",
    "testRunner",
    "affectedTests",
    "featureUnification",
    "envInputs",
    "runtimeInputs",
  ],
  workspace: [
    "testRunner",
    "affectedTests",
    "featureUnification",
    "namePrefix",
    ...sharedKeys,
    "project",
  ],
  project: ["name", "tags", "targets"],
  package: ["name", "artifacts", ...sharedKeys],
} as const;
const placeLabels: readonly [keyof typeof keysOf, string][] = [
  ["package", "[package.metadata.nx]"],
  ["workspace", "[workspace.metadata.nx]"],
  ["project", "[workspace.metadata.nx.project]"],
  ["plugin", "the options of the plugin's entry in nx.json"],
];
const placeOverrides: Record<string, string> = {
  namePrefix: "[workspace.metadata.nx] of a workspace's root manifest",
  name: "[package.metadata.nx] of a crate, or [workspace.metadata.nx.project] for a workspace project",
  artifacts: "[package.metadata.nx] of a crate",
};

function placeOf(key: string): string | undefined {
  if (key in placeOverrides) return placeOverrides[key];
  const places = placeLabels
    .filter(([place]) => (keysOf[place] as readonly string[]).includes(key))
    .map(([, label]) => label);
  return places.length === 0 ? undefined : formatList(places, "or");
}

// @mara implements REQ-METADATA-OVERRIDES
export function readPluginOptions(options: unknown): PluginOptions {
  const problems: string[] = [];
  if (options !== undefined && options !== null && !isRecord(options)) {
    throw new Error(
      `nx.json: ${pluginOptionsLabel} have to be an object, not ${JSON.stringify(options)}.`,
    );
  }
  const reader = new TableReader(
    "nx.json",
    pluginOptionsLabel,
    isRecord(options) ? options : {},
    problems,
  );
  reader.unknownKeys("plugin");
  const read: PluginOptions = {
    targetNames: {},
    locked: false,
    testRunner: reader.oneOf("testRunner", testRunners),
    affectedTests: reader.boolean("affectedTests"),
    featureUnification: reader.oneOf("featureUnification", featureUnifications),
    envInputs: reader.strings("envInputs", "the names of environment variables"),
    runtimeInputs: reader.strings("runtimeInputs", "commands"),
  };
  if (problems.length > 0) throw new Error(problems.join("\n"));
  // Keep legacy error phrasing from 0.1.
  read.targetNames = readTargetNames(options);
  read.locked = readLocked(options);
  return read;
}

export function readSettings(discovery: CargoDiscovery, options: PluginOptions): GraphSettings {
  const problems: string[] = [];
  const workspaces = new Map<CargoWorkspace, WorkspaceSettings>();
  const crates = new Map<string, ProjectSettings>();
  const workspaceProjects = new Map<CargoWorkspace, ProjectSettings>();
  for (const workspace of discovery.workspaces) {
    const rootIsCrate = workspace.report.packages.some(
      (p) => p.manifest_path === join(workspace.report.workspace_root, "Cargo.toml"),
    );
    const table = readWorkspaceTable(workspace, rootIsCrate, problems);
    const settings: WorkspaceSettings = {
      rootManifest: workspace.rootManifest,
      locked: options.locked,
      testRunner: table.testRunner ?? options.testRunner ?? "cargo",
      affectedTests: table.affectedTests ?? options.affectedTests ?? false,
      featureUnification: table.featureUnification ?? options.featureUnification,
      namePrefix: table.namePrefix,
      tags: table.tags,
      implicitDependencies: table.implicitDependencies,
      envInputs: union(options.envInputs, table.envInputs),
      runtimeInputs: union(options.runtimeInputs, table.runtimeInputs),
      fileInputs: table.fileInputs,
    };
    const runnerProblem = affectedTestsRunnerProblem(workspace.rootManifest, table, options);
    if (runnerProblem !== undefined) problems.push(runnerProblem);
    workspaces.set(workspace, settings);
    for (const pkg of workspace.members) {
      const own = readPackageTable(pkg, discovery.workspaceRoot, problems);
      crates.set(pkg.manifest_path, {
        workspace: settings,
        name: own.name,
        tags: union(settings.tags, own.tags),
        implicitDependencies: union(settings.implicitDependencies, own.implicitDependencies),
        envInputs: union(settings.envInputs, own.envInputs),
        runtimeInputs: union(settings.runtimeInputs, own.runtimeInputs),
        fileInputs: [...settings.fileInputs, ...own.fileInputs],
        artifacts: own.artifacts,
        targets: [...table.targets, ...own.targets],
      });
    }
    workspaceProjects.set(workspace, {
      workspace: settings,
      name: table.project.name,
      tags: union(settings.tags, table.project.tags),
      implicitDependencies: [],
      envInputs: [],
      runtimeInputs: [],
      fileInputs: [],
      targets: table.project.targets,
    });
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return new GraphSettings(options, workspaces, crates, workspaceProjects);
}

// @mara implements REQ-AFFECTED-TESTS
export function affectedTestsRunnerProblem(
  rootManifest: string,
  table: { testRunner?: TestRunner; affectedTests?: boolean },
  options: { testRunner?: TestRunner; affectedTests?: boolean },
): string | undefined {
  const affectedTests = table.affectedTests ?? options.affectedTests ?? false;
  const testRunner = table.testRunner ?? options.testRunner ?? "cargo";
  if (!affectedTests || testRunner === "nextest") return undefined;
  const from = (key: "testRunner" | "affectedTests"): string =>
    table[key] !== undefined
      ? `[workspace.metadata.nx] in ${rootManifest}`
      : options[key] !== undefined
        ? "the options of the plugin's entry in nx.json"
        : "the default";
  return `${rootManifest}: affectedTests is true (from ${from("affectedTests")}), but testRunner is "${testRunner}" (from ${from("testRunner")}): the selection of affected tests runs only with the nextest runner. Set testRunner = "nextest" under [workspace.metadata.nx] in ${rootManifest}, or in the options of the plugin's entry in nx.json, or remove affectedTests.`;
}

function readerFor(metadata: unknown, manifest: string, table: MetadataTable, problems: string[]) {
  const value = isRecord(metadata) ? metadata.nx : undefined;
  let obj: Record<string, unknown> = {};
  if (value !== undefined && value !== null) {
    if (isRecord(value)) obj = value;
    else
      problems.push(
        `${manifest}: "nx" in ${table.replace(/\.nx\]$/, "]")} has to be a table, not ${JSON.stringify(value)}.`,
      );
  }
  return new TableReader(manifest, table, obj, problems);
}

function readWorkspaceTable(workspace: CargoWorkspace, rootIsCrate: boolean, problems: string[]) {
  const manifest = workspace.rootManifest;
  const reader = readerFor(
    workspace.report.metadata,
    manifest,
    "[workspace.metadata.nx]",
    problems,
  );
  reader.unknownKeys("workspace");
  const project = reader.table("project");
  if (project !== undefined && rootIsCrate) {
    problems.push(
      `${manifest}: [workspace.metadata.nx.project] configures the workspace project, but this root manifest defines a crate, which is the workspace project. Move its settings to [package.metadata.nx] in ${manifest}.`,
    );
  }
  const projectReader = new TableReader(
    manifest,
    "[workspace.metadata.nx.project]",
    project ?? {},
    problems,
  );
  projectReader.unknownKeys("project");
  return {
    testRunner: reader.oneOf("testRunner", testRunners),
    affectedTests: reader.boolean("affectedTests"),
    featureUnification: reader.oneOf("featureUnification", featureUnifications),
    namePrefix: reader.string("namePrefix", false),
    ...readShared(reader, manifest),
    project: {
      name: projectReader.string("name", true),
      tags: projectReader.strings("tags", "tags"),
      targets: projectReader.targets(),
    },
  };
}

function readPackageTable(pkg: CargoPackage, repositoryRoot: string, problems: string[]) {
  const manifest = relative(repositoryRoot, pkg.manifest_path);
  const reader = readerFor(pkg.metadata, manifest, "[package.metadata.nx]", problems);
  reader.unknownKeys("package");
  const artifacts = reader.strings("artifacts", `kinds of artifact, "napi" or "wasm"`);
  const unknownKinds = artifacts.filter((k) => !(artifactKinds as readonly string[]).includes(k));
  if (unknownKinds.length > 0) {
    problems.push(
      `${manifest}: "artifacts" in [package.metadata.nx] names ${formatList(unknownKinds.map(quote))}, but the kinds of artifact are "napi" and "wasm"; an empty list means none.`,
    );
  }
  return {
    name: reader.string("name", true),
    artifacts: reader.has("artifacts") ? (artifacts as ArtifactKind[]) : undefined,
    ...readShared(reader, manifest),
  };
}

// @mara implements REQ-BUILD-SCRIPT-INPUTS
export function readCrateFileInputs(
  pkg: CargoPackage,
  report: CargoMetadata,
  repositoryRoot: string,
  problems: string[],
): FileInput[] {
  return readCrateTables(pkg, report, repositoryRoot, problems, (reader, manifest) =>
    reader.strings("fileInputs", "glob patterns").map((pattern) => ({ pattern, manifest })),
  ).flat();
}

// @mara implements REQ-INPUT-FILES
export function readCrateAddedInputs(
  pkg: CargoPackage,
  report: CargoMetadata,
  repositoryRoot: string,
  problems: string[],
): { envInputs: string[]; runtimeInputs: string[] } {
  const tables = readCrateTables(pkg, report, repositoryRoot, problems, (reader) => ({
    envInputs: reader.strings("envInputs", "the names of environment variables"),
    runtimeInputs: reader.strings("runtimeInputs", "commands"),
  }));
  return {
    envInputs: union(...tables.map((t) => t.envInputs)),
    runtimeInputs: union(...tables.map((t) => t.runtimeInputs)),
  };
}

function readCrateTables<T>(
  pkg: CargoPackage,
  report: CargoMetadata,
  repositoryRoot: string,
  problems: string[],
  read: (reader: TableReader, manifest: string) => T,
): T[] {
  return (
    [
      [report.metadata, join(report.workspace_root, "Cargo.toml"), "[workspace.metadata.nx]"],
      [pkg.metadata, pkg.manifest_path, "[package.metadata.nx]"],
    ] as const
  ).map(([metadata, manifestPath, table]) => {
    const manifest = relative(repositoryRoot, manifestPath);
    return read(readerFor(metadata, manifest, table, problems), manifest);
  });
}

const readShared = (reader: TableReader, manifest: string) => ({
  tags: reader.strings("tags", "tags"),
  targets: reader.targets(),
  implicitDependencies: reader.implicitDependencies(),
  envInputs: reader.strings("envInputs", "the names of environment variables"),
  runtimeInputs: reader.strings("runtimeInputs", "commands"),
  fileInputs: reader
    .strings("fileInputs", "glob patterns")
    .map((pattern) => ({ pattern, manifest })),
});

class TableReader {
  constructor(
    private readonly file: string,
    private readonly label: string,
    private readonly value: Record<string, unknown>,
    private readonly problems: string[],
  ) {}

  has = (key: string): boolean => this.value[key] !== undefined;

  private check<T>(key: string, valid: (v: unknown) => v is T, expected: string): T | undefined {
    const v = this.value[key];
    if (v === undefined) return undefined;
    if (valid(v)) return v;
    this.problems.push(
      `${this.file}: ${quote(key)} in ${this.label} has to be ${expected}, not ${JSON.stringify(v)}.`,
    );
    return undefined;
  }

  unknownKeys(place: keyof typeof keysOf): void {
    const known: readonly string[] = keysOf[place];
    for (const key of Object.keys(this.value)) {
      if (known.includes(key)) continue;
      const similar = known.find((c) => c.toLowerCase() === key.toLowerCase());
      const elsewhere = placeOf(key);
      this.problems.push(
        [
          `${this.file}: nx-rust does not know the key ${quote(key)} in ${this.label}.`,
          similar === undefined ? undefined : `Did you mean ${quote(similar)}?`,
          similar === undefined && key === "affectedTests" && place === "package"
            ? `A crate opts out of the selection of affected tests with affectedTests = false under [package.metadata.nx.targets.test.options].`
            : similar === undefined && elsewhere !== undefined
              ? `${quote(key)} can be set in ${elsewhere}.`
              : undefined,
          `The keys it knows there are ${formatList(known.map(quote))}.`,
        ]
          .filter((s) => s !== undefined)
          .join(" "),
      );
    }
  }

  string = (key: string, nonEmpty: boolean): string | undefined =>
    this.check(
      key,
      (v): v is string => typeof v === "string" && (!nonEmpty || v.trim() !== ""),
      nonEmpty ? "a string that is not empty" : "a string",
    );
  boolean = (key: string): boolean | undefined =>
    this.check(key, (v): v is boolean => typeof v === "boolean", "true or false");
  oneOf = <T extends string>(key: string, values: readonly T[]): T | undefined =>
    this.check(key, (v): v is T => values.includes(v as T), formatList(values.map(quote), "or"));
  strings = (key: string, what: string): string[] =>
    this.check(
      key,
      (v): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s !== ""),
      `a list of ${what}, each a string that is not empty`,
    ) ?? [];
  table = (key: string): Record<string, unknown> | undefined =>
    this.check(key, isRecord, "a table");

  implicitDependencies(): string[] {
    const entries = this.strings("implicitDependencies", "project names");
    const negated = entries.filter((e) => e.startsWith("!"));
    if (negated.length > 0) {
      this.problems.push(
        `${this.file}: "implicitDependencies" in ${this.label} has ${negated.length === 1 ? "the entry" : "the entries"} ${formatList(negated.map(quote))}, but the key only adds dependencies, so an entry starting with "!" is an error, whatever it names. Remove ${negated.length === 1 ? "it" : "them"}; nx-rust keeps the edge of every Cargo dependency.`,
      );
    }
    return entries.filter((e) => !e.startsWith("!"));
  }

  targets(): TargetTable[] {
    const tables: TargetTable[] = [];
    for (const [name, target] of Object.entries(this.table("targets") ?? {})) {
      const header = targetHeader(this.label as MetadataTable, name);
      if (!isRecord(target)) {
        this.problems.push(
          `${this.file}: ${header} has to be a table shaped like an Nx target, not ${JSON.stringify(target)}.`,
        );
        continue;
      }
      const problems = targetFieldProblems(target, (f) => `${this.file}: ${quote(f)} in ${header}`);
      if (problems.length > 0) {
        this.problems.push(...problems);
        continue;
      }
      tables.push({
        name,
        target: target as TargetConfiguration,
        manifest: this.file,
        table: this.label as MetadataTable,
      });
    }
    return tables;
  }
}

export const targetHeader = (table: MetadataTable, target: string, ...path: string[]): string =>
  `${table.slice(0, -1)}.targets.${[target, ...path].map((k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))).join(".")}]`;

const union = (...lists: (readonly string[])[]): string[] => [...new Set(lists.flat())];
const quote = (value: string): string => JSON.stringify(value);

// Validates known Nx 24 target fields (`nx/schemas/project-schema.json`); unknown
// target-level keys pass through, while executor options are checked in target-tables.ts.
// @mara implements REQ-METADATA-OVERRIDES
function targetFieldProblems(
  target: Record<string, unknown>,
  where: (field: string) => string,
): string[] {
  const problems: string[] = [];
  for (const [field, value] of Object.entries(target)) {
    const expected = targetFields[field]?.(value);
    if (expected !== undefined && expected !== true) {
      problems.push(`${where(field)} has to be ${expected}, not ${JSON.stringify(value)}.`);
    }
  }
  return problems;
}

type Check = (value: unknown) => true | string;
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const str: Check = (v) => isStr(v) || "a string";
const bool: Check = (v) => typeof v === "boolean" || "true or false";
const tbl: Check = (v) => isRecord(v) || "a table";
const strs: Check = (v) => isStrs(v) || "a list of strings";
const oneOf =
  (...values: string[]): Check =>
  (v) =>
    values.includes(v as string) || formatList(values.map(quote), "or");
const strOrStrs: Check = (v) => isStr(v) || isStrs(v) || "a string or a list of strings";
const posInt: Check = (v) =>
  (Number.isInteger(v) && (v as number) >= 1) || "a whole number of at least 1";

const tableOfKind = (value: unknown, kinds: Record<string, Record<string, Check>>): boolean => {
  if (!isRecord(value)) return false;
  const matched = Object.entries(kinds).filter(([key]) => key in value);
  return (
    matched.length === 1 && Object.entries(value).every(([k, v]) => matched[0][1][k]?.(v) === true)
  );
};
const strOrExclusiveKind = (v: unknown, kinds: Record<string, Record<string, Check>>): boolean =>
  isStr(v) ||
  (tableOfKind(v, kinds) && !("projects" in (v as object) && "dependencies" in (v as object)));

const inputKinds: Record<string, Record<string, Check>> = {
  fileset: { fileset: str, dependencies: bool, includeIgnored: bool, always: bool },
  runtime: { runtime: str },
  env: { env: str },
  externalDependencies: { externalDependencies: strs },
  dependentTasksOutputFiles: { dependentTasksOutputFiles: str, transitive: bool },
  json: { json: str, fields: strs, excludeFields: strs, always: bool },
  input: { input: str, projects: strOrStrs, dependencies: bool, always: bool },
};
const dependencyKinds: Record<string, Record<string, Check>> = {
  target: {
    target: str,
    projects: strOrStrs,
    dependencies: bool,
    params: oneOf("ignore", "forward"),
    options: oneOf("ignore", "forward"),
    inputs: bool,
    waitFor: oneOf("started", "ready"),
  },
};
const readyWhenOpts = { timeout: posInt, interval: posInt };
const readyWhenKinds: Record<string, Record<string, Check>> = {
  url: { url: str, ...readyWhenOpts },
  port: {
    port: (p) =>
      isStr(p) || (Number.isInteger(p) && (p as number) >= 0 && (p as number) <= 65535) || "a port",
    host: str,
    ...readyWhenOpts,
  },
  command: { command: str, ...readyWhenOpts },
  logMatches: { logMatches: strOrStrs, ...readyWhenOpts },
  signal: { signal: (s) => s === true || "true", timeout: posInt },
};

const targetFields: Record<string, Check> = {
  executor: str,
  command: str,
  defaultConfiguration: str,
  cache: bool,
  continuous: bool,
  parallelism: bool,
  options: tbl,
  metadata: tbl,
  ultracache: tbl,
  configurations: (v) =>
    (isRecord(v) && Object.values(v).every(isRecord)) ||
    "a table of configurations, each a table of options",
  outputs: strs,
  syncGenerators: strs,
  inputs: (v) =>
    (Array.isArray(v) && v.every((item) => strOrExclusiveKind(item, inputKinds))) ||
    'a list of inputs, each a string or one of the input tables of Nx, such as { env = "NAME" }',
  dependsOn: (v) =>
    (Array.isArray(v) && v.every((item) => strOrExclusiveKind(item, dependencyKinds))) ||
    'a list of dependencies, each a target name or a table with "target", such as { target = "build", projects = ["web"] }',
  readyWhen: (v) =>
    (isRecord(v) && v["..."] === true && Object.keys(v).length === 1) ||
    tableOfKind(v, readyWhenKinds) ||
    'a table with one of the keys "url", "port", "command", "logMatches" and "signal", such as { port = 8080 }',
  "...": (v) => v === true || "true",
};
