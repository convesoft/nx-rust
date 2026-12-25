import type { TargetConfiguration } from "@nx/devkit";
import { createHash } from "node:crypto";
import { join, posix, relative } from "node:path";
import { ConfiguredTools, noConfiguredTools } from "../cargo/configured-tools";
import { isRecord } from "../common";
import { type ArtifactSubject, producesArtifact, shellQuote } from "./artifact-kinds";
import { clippyConfigurationCommand } from "./clippy-input";
import type { LinkedFile } from "./linked-files";
import type { CargoWorkspace } from "./discovery";
import { digestFile, digestFolder, runIdVariable } from "./lockfile-task";
import { napiAddon, napiOutputFiles } from "./napi";
import { leavesFolder } from "./real-path";
import { recordedInput, scriptInputCommand, unrepeatableValue } from "./script-input";
import { compilingTargets, type InferredTargetName } from "./targets";
import { escapeGlob } from "./visibility";
import { wasmPackageFolder } from "./wasm";

// Must be `"default"` because `^<name>` fails hashing if any dependency (e.g. a JS project)
// lacks that named input, whereas every Nx project has `"default"`.
export const crateInputName = "default";

export type Input = NonNullable<TargetConfiguration["inputs"]>[number];
export type InputDefinition = Exclude<Input, string>;
export type FeatureUnification = "hakari" | "cargo" | "workspace-build";
export type TestRunner = "cargo" | "nextest";

export interface InputSettings {
  featureUnification: FeatureUnification;
  hakari?: { configFile: string; hackManifest: string };
  testRunner: TestRunner;
  affectedTests?: boolean;
  added: AddedInputs;
}

export interface AddedInputs {
  envInputs: readonly string[];
  runtimeInputs: readonly string[];
  fileInputs: readonly InputDefinition[];
}

export const defaultInputSettings: InputSettings = {
  featureUnification: "workspace-build",
  testRunner: "cargo",
  added: { envInputs: [], runtimeInputs: [], fileInputs: [] },
};

export type PluginInput =
  | { kind: "node"; packageName: string }
  | { kind: "option"; version: string; packageName?: string }
  | { kind: "uncached"; reason: string };

export interface InputSubject extends ArtifactSubject {
  root: string;
  workspace: CargoWorkspace;
  isWorkspaceProject: boolean;
}

export interface InputContext {
  repositoryRoot: string;
  plugin: PluginInput;
  repositoryDefault: readonly Input[];
  /** Allowed environment names that sh/dash can drop before starting awk, sorted by name. */
  nonShellNames: readonly string[];
  pathDependencyInputs: ReadonlyMap<string, readonly Input[]>;
  redirectedInputs: ReadonlyMap<string, readonly Input[]>;
  outsideCrateInputs?: ReadonlyMap<string, readonly Input[]>;
  incompleteInputs?: ReadonlyMap<string, string>;
  pathPackageManifests?: ReadonlyMap<string, readonly string[]>;
}

export const environmentVariables = [
  "RUSTFLAGS",
  "CARGO_ENCODED_RUSTFLAGS",
  "RUSTDOCFLAGS",
  "CARGO_ENCODED_RUSTDOCFLAGS",
  "RUSTC",
  "RUSTC_WRAPPER",
  "RUSTC_WORKSPACE_WRAPPER",
  "RUSTDOC",
  "RUSTC_BOOTSTRAP",
  "CARGO_BUILD_TARGET",
  "CARGO_BUILD_RUSTFLAGS",
  "CARGO_BUILD_RUSTDOCFLAGS",
  "CARGO_BUILD_RUSTC",
  "CARGO_BUILD_RUSTC_WRAPPER",
  "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
  "CARGO_BUILD_RUSTDOC",
  "CC",
  "CXX",
  "AR",
  "CFLAGS",
  "CXXFLAGS",
  "PKG_CONFIG_PATH",
  "MACOSX_DEPLOYMENT_TARGET",
  "OPENSSL_DIR",
  "OPENSSL_LIB_DIR",
  "OPENSSL_INCLUDE_DIR",
  "OPENSSL_STATIC",
  "OPENSSL_NO_VENDOR",
] as const;

/** Cached targets plus uncached targets (`fmt`, `bench`, `run`) that need inputs for `nx affected`. */
export const crateInputTargets: ReadonlySet<InferredTargetName> = new Set([
  "build",
  "check",
  "lint",
  "test",
  "fmt-check",
  "fmt",
  "bench",
  "run",
  "napi-build",
  "wasm-build",
  "doc",
]);

const workspaceFileNames = [
  "rust-toolchain.toml",
  "rust-toolchain",
  ".cargo/config.toml",
  ".cargo/config",
];

const toolFileNames: Partial<Record<InferredTargetName, readonly string[]>> = {
  lint: ["clippy.toml", ".clippy.toml"],
  "fmt-check": ["rustfmt.toml", ".rustfmt.toml"],
  fmt: ["rustfmt.toml", ".rustfmt.toml"],
};

// @mara implements REQ-INPUT-FILES
export function namedInputs(
  subject: InputSubject,
  context: InputContext,
  settings: InputSettings = defaultInputSettings,
): Record<string, Input[]> {
  const crateFiles: Input[] = ["{projectRoot}/**/*"];
  if (subject.isWorkspaceProject) {
    crateFiles.push("!{projectRoot}/Cargo.lock");
  }
  // Exclude `napi-build` and `wasm-build` outputs written into the crate folder.
  if (producesArtifact(subject, "napi")) {
    crateFiles.push(
      ...napiOutputFiles(napiAddon(subject, context)).map((file) => `!{projectRoot}/${file}`),
    );
  }
  if (producesArtifact(subject, "wasm")) {
    crateFiles.push(`!{projectRoot}/${wasmPackageFolder}/**/*`);
  }
  const workspaceRoot = workspaceFolder(subject, context);
  if (workspaceRoot !== subject.root) {
    crateFiles.push(fromRoot(workspaceRoot, "Cargo.toml"));
  }
  const pathDependencies = subject.pkg
    ? (context.pathDependencyInputs.get(subject.pkg.manifest_path) ?? [])
    : [];
  const own: Input[] = [
    ...settings.added.fileInputs,
    ...settings.added.envInputs.map((env) => ({ env })),
    ...settings.added.runtimeInputs.map((runtime) => ({ runtime })),
    ...context.repositoryDefault,
  ];
  return {
    [crateInputName]: [...crateFiles, ...withoutRepeatedAdditions(pathDependencies, own), ...own],
  };
}

function withoutRepeatedAdditions(inputs: readonly Input[], elsewhere: readonly Input[]): Input[] {
  const held = new Set(elsewhere.map(additionKey).filter((key) => key !== undefined));
  return inputs.filter((input) => {
    const key = additionKey(input);
    return key === undefined || !held.has(key);
  });
}

function additionKey(input: Input): string | undefined {
  if (!isRecord(input)) return undefined;
  if ("env" in input && typeof input.env === "string") return `env:${input.env}`;
  if ("runtime" in input && typeof input.runtime === "string") return `runtime:${input.runtime}`;
  return undefined;
}

/** Keeps entries from `nx.json`'s `default` named input except `{projectRoot}` filesets and self-references. */
export function repositoryDefaultInputs(namedInputs: unknown): Input[] {
  const entries = isRecord(namedInputs) ? namedInputs[crateInputName] : undefined;
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry): entry is Input => {
    if (typeof entry === "string") {
      return entry !== crateInputName && !/^!?\{projectRoot\}/.test(entry);
    }
    if (!isRecord(entry)) return false;
    return typeof entry.fileset !== "string" || !/^!?\{projectRoot\}/.test(entry.fileset);
  });
}

// @mara implements REQ-ENV-ALLOWLIST
// @mara implements REQ-TOOLCHAIN-KEY
// @mara implements ADR-DECLARED-INPUTS
export function targetInputs(
  target: InferredTargetName,
  subject: InputSubject,
  context: InputContext,
  settings: InputSettings = defaultInputSettings,
  readsDigest = false,
): Input[] | undefined {
  if (!crateInputTargets.has(target)) return undefined;
  const workspaceRoot = workspaceFolder(subject, context);
  const redirected =
    subject.pkg === undefined
      ? []
      : (context.redirectedInputs.get(subject.pkg.manifest_path) ?? []);
  const named = namedInputs(subject, context, settings)[crateInputName];
  // Keep the known folders for nx affected even when missing metadata rules out a cache hit.
  const outside =
    (readsDigest ||
      (compilingTargets.includes(target) &&
        context.incompleteInputs?.has(subject.workspace.root))) &&
    settings.featureUnification !== "hakari"
      ? withoutHeldInputs(context.outsideCrateInputs?.get(wholeWorkspaceKey(subject)) ?? [], [
          ...named,
          ...redirected,
        ])
      : [];
  const nextest = target === "test" && settings.testRunner === "nextest";
  const nonShellNames = context.nonShellNames.filter(
    (name) => nextest || !name.startsWith("NEXTEST_"),
  );
  const probe = (name: string, command: string) => ({
    runtime: recordedInput(subject.root, target, name, command),
  });
  const after: Input[] = [
    ...(settings.featureUnification === "hakari"
      ? hackCrateInputs(settings, readsDigest)
      : memberManifests(subject.workspace, context.repositoryRoot, subject.pkg?.manifest_path)),
    ...outside,
    ...(subject.workspace.linkedFiles ?? []).flatMap((link) =>
      linkedFileInputs(target, subject, link),
    ),
    ...toolConfigurationInputs(target, subject, workspaceRoot, settings),
    ...(target === "fmt" || target === "fmt-check"
      ? []
      : externalDependencyInputs(target, subject, workspaceRoot, readsDigest, settings)),
    ...environmentInputs(target),
    ...nonShellNames.map((env) => ({ env })),
    ...(target === "lint"
      ? [
          probe(
            "clippy",
            clippyConfigurationCommand(workspaceRoot, subject.workspace.clippyFolders),
          ),
        ]
      : []),
    probe(
      "toolchain",
      toolchainCommand(
        workspaceRoot,
        subject.workspace.configuredTools ?? noConfiguredTools,
        rustdocTargets.has(target),
        nextest,
        nonShellNames,
      ),
    ),
    ...(target === "test" && settings.affectedTests === true
      ? [probe("test mode", testModeCommand(workspaceRoot))]
      : []),
    pluginVersionInput(context.plugin),
  ];
  return [
    crateInputName,
    `^${crateInputName}`,
    ...workspaceFiles(subject, context.repositoryRoot),
    ...withoutRepeatedAdditions(redirected, [...named, ...after]),
    ...after,
  ];
}

function hackCrateInputs(settings: InputSettings, readsDigest: boolean): Input[] {
  if (!readsDigest || settings.hakari === undefined) return [];
  return [
    `{workspaceRoot}/${settings.hakari.hackManifest}`,
    `{workspaceRoot}/${settings.hakari.configFile}`,
  ];
}

export function wholeWorkspaceKey(subject: Pick<InputSubject, "pkg" | "workspace">): string {
  return subject.pkg?.manifest_path ?? join(subject.workspace.report.workspace_root, "Cargo.toml");
}

// @mara implements REQ-EXTERNAL-DEPS
export function holdsEveryDigest(
  target: InferredTargetName,
  subject: Pick<InputSubject, "pkg">,
  settings: Pick<InputSettings, "featureUnification">,
): boolean {
  return target === "doc" || subject.pkg === undefined || settings.featureUnification !== "hakari";
}

function withoutHeldInputs(inputs: readonly Input[], held: readonly Input[]): Input[] {
  const entries = new Set(held.map((input) => JSON.stringify(input)));
  return withoutRepeatedAdditions(inputs, held).filter(
    (input) => !entries.has(JSON.stringify(input)),
  );
}

const rustdocTargets: ReadonlySet<InferredTargetName> = new Set(["doc", "test"]);

function workspaceFiles(subject: InputSubject, repositoryRoot: string, own = false): string[] {
  const files: string[] = [];
  for (const included of subject.workspace.configIncludes ?? []) {
    const path = repositoryPath(repositoryRoot, included);
    if (path !== undefined && path !== "") files.push(`{workspaceRoot}/${path}`);
  }
  for (const folder of [...(own ? [subject.root] : []), ...foldersAbove(subject.root)]) {
    files.push(...workspaceFileNames.map((name) => fromRoot(folder, name)));
  }
  return files;
}

export function memberManifests(
  workspace: CargoWorkspace,
  repositoryRoot: string,
  except?: string,
): string[] {
  const members = new Set(workspace.report.workspace_members);
  return workspace.report.packages
    .filter((pkg) => members.has(pkg.id) && pkg.manifest_path !== except)
    .map((pkg) => repositoryPath(repositoryRoot, pkg.manifest_path))
    .filter((path): path is string => path !== undefined && path !== "")
    .sort()
    .map((path) => `{workspaceRoot}/${path}`);
}

function toolConfigurationInputs(
  target: InferredTargetName,
  subject: InputSubject,
  workspaceRoot: string,
  settings: InputSettings,
): Input[] {
  if (target === "test") {
    return settings.testRunner === "nextest" && workspaceRoot !== subject.root
      ? [fromRoot(workspaceRoot, ".config/nextest.toml")]
      : [];
  }
  const names = toolFileNames[target];
  if (!names) return [];
  const inputs: Input[] = foldersAbove(subject.root).flatMap((folder) =>
    names.map((name) => fromRoot(folder, name)),
  );
  const tool = target === "lint" ? "clippy" : "rustfmt";
  const links = subject.pkg && subject.workspace.linkedToolConfigs?.get(subject.pkg.manifest_path);
  for (const link of links ?? []) {
    if (link.tool !== tool) continue;
    inputs.push(
      ...linkedFileInputs(target, subject, {
        file: link.file,
        targets: link.target === undefined ? [] : [link.target],
      }),
    );
  }
  return inputs;
}

// Nx can reuse a link's hash after an edit to its destination, even without
// the daemon. Read through the link on each cache lookup.
// @mara implements REQ-INPUT-FILES
function linkedFileInputs(
  target: InferredTargetName,
  subject: InputSubject,
  link: LinkedFile,
): Input[] {
  const command = scriptInputCommand(
    join(__dirname, "print-linked-file.js"),
    link.file,
    ...(link.digest === undefined ? [] : [link.digest]),
  );
  // An included Cargo configuration file could be a tool's too.
  const name = `${link.digest === undefined ? "tool" : "workspace"} link ${link.file}`;
  return [
    ...link.targets.map((path) => `{workspaceRoot}/${escapeGlob(path)}`),
    ...(target === "fmt" ? [] : [{ runtime: recordedInput(subject.root, target, name, command) }]),
  ];
}

export function externalDependencyInputs(
  target: InferredTargetName,
  subject: InputSubject,
  workspaceRoot: string,
  readsDigest: boolean,
  settings: Pick<InputSettings, "featureUnification"> = defaultInputSettings,
): InputDefinition[] {
  if (!readsDigest) {
    return [{ fileset: fromRoot(workspaceRoot, "Cargo.lock"), includeIgnored: true }];
  }
  const digests =
    subject.pkg === undefined || holdsEveryDigest(target, subject, settings)
      ? `${digestFolder(workspaceRoot)}/*.digest`
      : digestFile(workspaceRoot, subject.pkg.name);
  return [{ dependentTasksOutputFiles: digests }, { env: runIdVariable }];
}

// Named from `{workspaceRoot}` because patterns under `{projectRoot}` miss nested crate projects.
// @mara implements ADR-LOCKFILE-TASK
export function lockfileInputs(
  target: "lockfile" | "hakari-check",
  subject: InputSubject,
  context: InputContext,
): Input[] {
  const workspaceRoot = workspaceFolder(subject, context);
  const manifests = new Set([
    ...memberManifests(subject.workspace, context.repositoryRoot),
    ...(context.pathPackageManifests?.get(workspaceRoot) ?? []),
  ]);
  manifests.delete(fromRoot(workspaceRoot, "Cargo.toml"));
  return [
    { fileset: fromRoot(workspaceRoot, "Cargo.lock"), includeIgnored: true },
    fromRoot(workspaceRoot, "Cargo.toml"),
    ...[...manifests].sort(),
    ...workspaceFiles({ ...subject, root: workspaceRoot }, context.repositoryRoot, true),
    ...(subject.workspace.linkedFiles ?? []).flatMap((link) =>
      linkedFileInputs(target, subject, link),
    ),
    pluginVersionInput(context.plugin),
  ];
}

export function environmentInputs(target: InferredTargetName): InputDefinition[] {
  const names: string[] = [...environmentVariables];
  if (compilingTargets.includes(target)) names.push("CARGO_BUILD_WARNINGS");
  if (target === "lint") names.push("CLIPPY_CONF_DIR");
  return names.map((env) => ({ env }));
}

// Single shell probe printing rustc/rustdoc/nextest versions (with RUSTUP_AUTO_INSTALL=0),
// a digest of `nonShellNames` (which dash can drop before awk, while Nx hashes `env` values only),
// and sorted `CARGO_PROFILE_*` / `CARGO_TARGET_*` (excluding `CARGO_TARGET_DIR`) / `NEXTEST_*` vars.
export function toolchainCommand(
  workspaceRoot: string,
  tools: ConfiguredTools = noConfiguredTools,
  rustdoc = false,
  nextest = false,
  nonShellNames: readonly string[] = [],
): string {
  const folder = workspaceRoot === "." ? "." : `./${workspaceRoot}`;
  const versions = [
    versionCommand("rustc"),
    namedToolVersion("RUSTC", tools.rustc),
    ...(rustdoc ? [namedToolVersion("RUSTDOC", tools.rustdoc)] : []),
  ];
  return [
    // In a subshell before the toolchain's versions, whose `cd` stays in effect for the rest of the command.
    ...(nextest
      ? [
          `( cd ${shellQuote(folder)} && ${versionCommand("cargo nextest", "--version")} ) || echo 'cargo-nextest: not found'`,
        ]
      : []),
    `{ cd ${shellQuote(folder)} && ${versions.join(" && ")} || ${unrepeatableValue}; }`,
    ...(nonShellNames.length === 0
      ? []
      : [`echo names ${createHash("sha256").update(JSON.stringify(nonShellNames)).digest("hex")}`]),
    variablesCommand(nextest ? nextestVariables : "^CARGO_(PROFILE|TARGET)_"),
    "true",
  ].join("; ");
}

const nextestVariables = "^(CARGO_(PROFILE|TARGET)_|NEXTEST_)";

/** Whether `command` is the plugin's own toolchain probe that lists `NEXTEST_*` variables. */
export function isNextestToolchainCommand(command: string): boolean {
  return command.endsWith(`; ${variablesCommand(nextestVariables)}; true`);
}

/** Trailing sentinel so Nx's trailing-whitespace trim cannot strip spaces from the last variable value. */
export const variablesEnd = "end of variables";

// Reads awk's ENVIRON (handling multiline values safely), escapes `\` and `\n`, sorts bytewise.
function variablesCommand(pattern: string): string {
  const program = [
    "function escaped(text, out, i, c) {",
    'out = ""; for (i = 1; i <= length(text); i++) { c = substr(text, i, 1);',
    'if (c == "\\\\") out = out "\\\\\\\\"; else if (c == "\\n") out = out "\\\\n"; else out = out c }',
    "return out }",
    "BEGIN { n = 0; for (name in ENVIRON) {",
    `if (name !~ /${pattern}/ || name == "CARGO_TARGET_DIR") continue;`,
    'line = name "=" ENVIRON[name];',
    'if (index(line, "\\\\") || index(line, "\\n")) line = escaped(line);',
    "for (i = n++; i > 0 && lines[i - 1] > line; i--) lines[i] = lines[i - 1];",
    "lines[i] = line }",
    `for (i = 0; i < n; i++) print lines[i]; print "${variablesEnd}" }`,
  ].join(" ");
  return `{ LC_ALL=C awk '${program}' || ${unrepeatableValue}; }`;
}

function namedToolVersion(variable: "RUSTC" | "RUSTDOC", configured: readonly string[]): string {
  const setting = `CARGO_BUILD_${variable}`;
  const fromEnvironment = versionCommand(`"\${${variable}-$${setting}}"`);
  const fromConfiguration = configured
    .map((program) => versionCommand(shellQuote(program)))
    .join(" && ");
  return [
    `if [ -n "\${${variable}+x}\${${setting}+x}" ]; then ${fromEnvironment};`,
    ...(fromConfiguration === "" ? [] : [`else ${fromConfiguration};`]),
    "fi",
  ].join(" ");
}

function versionCommand(program: string, flag = "-Vv"): string {
  return `RUSTUP_AUTO_INSTALL=0 ${program} ${flag} 2>/dev/null`;
}

const artifactFoldersScript = join(__dirname, "..", "cargo", "print-artifact-folders.js");

export function artifactFoldersCommand(
  workspaceRoot: string,
  script = artifactFoldersScript,
): string {
  return scriptInputCommand(script, workspaceRoot);
}

const testModeScript = join(__dirname, "..", "executors", "print-test-mode.js");

// @mara implements REQ-TEST-MODE-KEY
// @mara implements ADR-ONE-TEST-TARGET
export function testModeCommand(workspaceRoot: string, script = testModeScript): string {
  return scriptInputCommand(script, workspaceRoot);
}

// Empty `externalDependencies` isolates targets from unrelated JS lockfile changes when no npm node exists.
export function pluginVersionInput(plugin: PluginInput): InputDefinition {
  return {
    externalDependencies:
      plugin.kind !== "uncached" && plugin.packageName ? [plugin.packageName] : [],
  };
}

function workspaceFolder(subject: InputSubject, context: InputContext): string {
  return repositoryPath(context.repositoryRoot, subject.workspace.report.workspace_root) || ".";
}

function foldersAbove(folder: string): string[] {
  const folders: string[] = [];
  let current = folder;
  while (current !== ".") {
    current = posix.dirname(current);
    folders.push(current);
  }
  return folders;
}

function fromRoot(folder: string, file: string): string {
  return folder === "." ? `{workspaceRoot}/${file}` : `{workspaceRoot}/${folder}/${file}`;
}

function repositoryPath(repositoryRoot: string, path: string): string | undefined {
  const inside = relative(repositoryRoot, path);
  return leavesFolder(inside) ? undefined : inside;
}
