import type { TargetConfiguration } from "@nx/devkit";
import { createHash } from "node:crypto";
import { join, posix, relative } from "node:path";
import { ConfiguredTools, noConfiguredTools } from "../cargo/configured-tools";
import type { CargoPackage } from "../cargo/metadata";
import { clippyConfigurationCommand } from "./clippy-input";
import type { CargoWorkspace } from "./discovery";
import { digestFile, digestFolder, runIdVariable } from "./lockfile-task";
import { napiAddon, napiOutputFiles, producesNodeAddon } from "./napi";
import { recordedInput, scriptInputCommand, unrepeatableValue } from "./script-input";
import type { ArtifactKind } from "./settings";
import type { InferredTargetName } from "./targets";
import { escapeGlob } from "./visibility";
import { producesWasmPackage, wasmPackageFolder } from "./wasm";

/**
 * The name of the crate's own named input: the files that decide what the
 * crate is when another crate builds it, the folders of the crates without a
 * project that it reaches, what the repository adds to its key, and the
 * repository's own `default` apart from its patterns under the project's
 * folder. Dependents hash it through `^default`.
 *
 * It is `default` because a `^` input fails the hash of a task when a project
 * that the task's project depends on has no named input of that name, and a crate can
 * depend on a project of another
 * plugin, such as a JS project. Every project has a `default`: Nx's own,
 * `{projectRoot}/**\/*`, or the one in `nx.json`.
 */
export const crateInputName = "default";

/** An input as a target or a named input lists it. */
export type Input = NonNullable<TargetConfiguration["inputs"]>[number];

/** An input that is not a named input or a file pattern written as a string. */
export type InputDefinition = Exclude<Input, string>;

export type FeatureUnification = "hakari" | "cargo" | "workspace-build";

export type TestRunner = "cargo" | "nextest";

/**
 * The settings that change a crate's inputs, from the
 * plugin options and the metadata tables, with the strategy that the
 * workspace uses (`workspaceStrategy` in `unification.ts`).
 */
export interface InputSettings {
  /** The workspace's validated feature strategy. */
  featureUnification: FeatureUnification;
  /**
   * Under `hakari`, the files that stand in for the other members' manifests, relative to
   * the repository root: the
   * configuration file of cargo-hakari and the hack crate's manifest.
   */
  hakari?: { configFile: string; hackManifest: string };
  /** The workspace's test runner. */
  testRunner: TestRunner;
  /**
   * Whether the workspace uses the selection of affected tests
   * (`affectedTests`), which gives its `test` the test mode input. Absent means it does not.
   */
  affectedTests?: boolean;
  /**
   * What the repository adds to the crate's key with `envInputs`,
   * `runtimeInputs` and `fileInputs`, at every level that sets them. They go into the crate's own
   * named input, so that its dependents hash them too.
   */
  added: AddedInputs;
}

/** What the repository adds to a crate's key. */
export interface AddedInputs {
  /** Names of environment variables. */
  envInputs: readonly string[];
  /** Commands whose output joins the key. */
  runtimeInputs: readonly string[];
  /**
   * Filesets for the patterns of `fileInputs`, already resolved against the
   * folder of the manifest that holds them, with `includeIgnored`
   * (`declaredFiles` in `declared-files.ts`).
   */
  fileInputs: readonly InputDefinition[];
}

/** The settings of a workspace that sets none of them. */
export const defaultInputSettings: InputSettings = {
  featureUnification: "workspace-build",
  testRunner: "cargo",
  added: { envInputs: [], runtimeInputs: [], fileInputs: [] },
};

/** How Nx hashes the graph plugin and executor versions. */
export type PluginInput =
  | { kind: "node"; packageName: string }
  | { kind: "option"; version: string; packageName?: string }
  | { kind: "uncached"; reason: string };

/** What the inputs of a project's targets need to know about the project. */
export interface InputSubject {
  /** The project's folder, relative to the repository root: `.` for the root itself. */
  root: string;
  /** The workspace the project belongs to. */
  workspace: CargoWorkspace;
  /** The crate; absent for a workspace project without a crate. */
  pkg?: CargoPackage;
  /** Whether the project hosts the workspace's own targets. */
  isWorkspaceProject: boolean;
  /** The project's settings, of which the crate's `artifacts` replace the inference of artifact targets. */
  settings?: { artifacts?: readonly ArtifactKind[] };
}

/** What the inputs of every project share. */
export interface InputContext {
  /** The absolute path of the repository root. */
  repositoryRoot: string;
  /** How the plugin's version reaches the keys. */
  plugin: PluginInput;
  /**
   * The entries of the repository's `default` named input that the crate's
   * own keeps ({@link repositoryDefaultInputs}).
   */
  repositoryDefault: readonly Input[];
  /** Allowed environment names that sh can drop before starting awk, sorted by name. */
  nonShellNames: readonly string[];
  /**
   * The inputs for the crates without a project that each crate reaches, by
   * the crate's manifest path: each one's folder, the root manifest of its
   * workspace, its declared files and the variables and commands it adds
   * (`findCrateFolders` in `path-dependencies.ts`).
   */
  pathDependencyInputs: ReadonlyMap<string, readonly Input[]>;
  /**
   * The inputs for the redirected crates with a project that each crate may
   * use but has no edge to, by the crate's manifest path: the same for each
   * one and for the crates that cargo builds with it
   * (`RedirectedUse.brings`).
   */
  redirectedInputs: ReadonlyMap<string, readonly Input[]>;
  /**
   * The inputs for the path crates outside a crate's workspace that any
   * member of the workspace reaches, which a build of the whole workspace
   * compiles with it, by the
   * key of {@link wholeWorkspaceKey}: each one's folder, the root manifest
   * of its workspace, its declared files and the variables and commands it
   * adds, as for a path dependency without a project, without the crates
   * whose folders the crate's inputs hold already (`findCrateFolders` in
   * `path-dependencies.ts`). A crate's own manifest decides the features it
   * asks of a member, and a variable or command it adds can stand for files
   * that Nx cannot see, such as that manifest.
   */
  outsideCrateInputs?: ReadonlyMap<string, readonly Input[]>;
  /** Why a workspace's transitive path inputs are incomplete, by workspace root. */
  incompleteInputs?: ReadonlyMap<string, string>;
  /**
   * The manifests inside the repository of the path packages that each
   * workspace's members reach, by the workspace's root folder relative to
   * the repository root, as `{workspaceRoot}` paths: the crates of path
   * dependencies, with a project or without, and those of the workspace's
   * `[patch]` and `[replace]` entries, with the path packages behind them.
   * The lockfile task reads them as inputs.
   */
  pathPackageManifests?: ReadonlyMap<string, readonly string[]>;
}

/**
 * The environment variables that every cached target hashes,
 * apart from those for a triple and those for some targets only.
 */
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

/** The targets that compile, which hash `CARGO_BUILD_WARNINGS`. */
const compilingTargets: ReadonlySet<InferredTargetName> = new Set([
  "build",
  "check",
  "lint",
  "test",
  "bench",
  "run",
  "napi-build",
  "wasm-build",
  "doc",
]);

/**
 * The targets with crate inputs include cached targets and `fmt`, `bench` and `run`,
 * which are not cached but
 * whose inputs make `nx affected` select them.
 */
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

/**
 * The files of the toolchain and of Cargo's configuration that apply in a
 * folder and below it. Cargo reads `.cargo/config`, the older name, where it
 * exists, in place of `.cargo/config.toml`.
 */
const workspaceFileNames = [
  "rust-toolchain.toml",
  "rust-toolchain",
  ".cargo/config.toml",
  ".cargo/config",
];

/** The configuration files of the tool that a target runs, looked up from the crate up to the root. */
const toolFileNames: Partial<Record<InferredTargetName, readonly string[]>> = {
  lint: ["clippy.toml", ".clippy.toml"],
  "fmt-check": ["rustfmt.toml", ".rustfmt.toml"],
  fmt: ["rustfmt.toml", ".rustfmt.toml"],
};

/**
 * The project's named inputs: {@link crateInputName}, which its targets and
 * those of its dependents hash.
 *
 * It holds every file of the project's folder that belongs to no nested
 * project, except the files that `napi-build` writes there
 * ({@link napiOutputFiles}), the package folder that `wasm-build` writes
 * there ({@link wasmPackageFolder}) and the workspace's `Cargo.lock` where the
 * folder is the workspace root, which reaches the keys of the crate and of those that
 * depend on it only through the digests of the lockfile task
 * ({@link externalDependencyInputs}); the root manifest of the crate's
 * workspace, whose fields the crate can inherit, also when another
 * workspace builds it; the folder and
 * workspace manifest of every crate without a project that the crate
 * reaches, with what each of them declares and adds; what the repository
 * adds; and the repository's own `default` without its patterns under the
 * project's folder. A variable or command that a crate without a project
 * adds appears once, and not where the crate's own additions or the
 * repository's `default` hold it ({@link withoutRepeatedAdditions}). A
 * pattern that the repository negates in a target's own `inputs` takes
 * files out of it, on the repository's responsibility.
 */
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
  // The files that `napi-build` and `wasm-build` write into the crate's
  // folder are their outputs and no input.
  if (producesNodeAddon(subject)) {
    crateFiles.push(
      ...napiOutputFiles(napiAddon(subject, context)).map((file) => `!{projectRoot}/${file}`),
    );
  }
  if (producesWasmPackage(subject)) {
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

/**
 * `inputs` without the `env` and `runtime` entries whose variable or
 * command `elsewhere` holds already, so that a variable or command that
 * several crates add, or that the crate adds itself, is declared once. Other entries stay.
 */
function withoutRepeatedAdditions(inputs: readonly Input[], elsewhere: readonly Input[]): Input[] {
  const held = new Set(elsewhere.map(additionKey).filter((key) => key !== undefined));
  return inputs.filter((input) => {
    const key = additionKey(input);
    return key === undefined || !held.has(key);
  });
}

// What an `env` or `runtime` entry names, as one string; `undefined` for
// any other input.
function additionKey(input: Input): string | undefined {
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  if ("env" in input && typeof input.env === "string") {
    return `env:${input.env}`;
  }
  if ("runtime" in input && typeof input.runtime === "string") {
    return `runtime:${input.runtime}`;
  }
  return undefined;
}

/**
 * The entries of the repository's `default` named input, from `nx.json`,
 * that a crate's own `default` keeps: every entry but a file set under
 * `{projectRoot}`, negated or not, and a reference to `default` itself.
 * Named inputs such as `sharedGlobals`, `env`, `runtime` and
 * `externalDependencies` entries and file sets under `{workspaceRoot}` thus
 * still reach a crate's key, while what the crate hashes of its own folder
 * is the plugin's to say. Nx's own `default`, where `nx.json`
 * has none, holds nothing else.
 */
export function repositoryDefaultInputs(namedInputs: unknown): Input[] {
  const entries = (namedInputs as Record<string, unknown> | undefined)?.[crateInputName];
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.filter((entry): entry is Input => {
    if (typeof entry === "string") {
      return entry !== crateInputName && !/^!?\{projectRoot\}/.test(entry);
    }
    if (typeof entry !== "object" || entry === null) {
      return false;
    }
    const fileset = (entry as { fileset?: unknown }).fileset;
    return typeof fileset !== "string" || !/^!?\{projectRoot\}/.test(fileset);
  });
}

/**
 * A target's inputs include the crate's files and those of its dependencies, the
 * workspace files, the redirected crates that the crate may use without an
 * edge, the members' manifests, the path crates outside the workspace that
 * any member reaches, the tool's configuration, the external dependencies,
 * the environment, the toolchain with Cargo's profile and target
 * variables, and the plugin. A variable or command that a redirected crate
 * without an edge or a crate outside the workspace adds appears once, and
 * not where the crate's named input or another entry of the target holds
 * it.
 *
 * Under the `cargo` and `workspace-build` strategies, a target that reads
 * digests holds what a build of the whole workspace compiles the crate
 * with: the digests of every member ({@link holdsEveryDigest}) and the
 * crates outside the workspace that any member reaches
 * ({@link InputContext.outsideCrateInputs}), beside every member's manifest.
 *
 * @param readsDigest Whether the target depends on the workspace's lockfile
 *   task and hashes digests of it: a cached target other than `fmt-check`.
 * @returns `undefined` for targets with separate inputs.
 *   `lockfile`, `audit`, `deny` and `update` keep their own inputs.
 */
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
  if (!crateInputTargets.has(target)) {
    return undefined;
  }
  const workspaceRoot = workspaceFolder(subject, context);
  const redirected =
    subject.pkg === undefined
      ? []
      : (context.redirectedInputs.get(subject.pkg.manifest_path) ?? []);
  const named = namedInputs(subject, context, settings)[crateInputName];
  // Keep the known folders for nx affected even when missing metadata rules out a cache hit.
  const outside =
    (readsDigest ||
      (compilingTargets.has(target) && context.incompleteInputs?.has(subject.workspace.root))) &&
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
  const probe = (command: string) => ({ runtime: recordedInput(subject.root, target, command) });
  const after: Input[] = [
    ...(settings.featureUnification === "hakari"
      ? hackCrateInputs(settings, readsDigest)
      : memberManifestInputs(subject, context)),
    ...outside,
    ...toolConfigurationInputs(target, subject, workspaceRoot, settings),
    ...(target === "fmt" || target === "fmt-check"
      ? []
      : externalDependencyInputs(target, subject, workspaceRoot, readsDigest, settings)),
    ...environmentInputs(target),
    ...nonShellNames.map((env) => ({ env })),
    ...(target === "lint"
      ? [probe(clippyConfigurationCommand(workspaceRoot, subject.workspace.clippyFolders))]
      : []),
    probe(
      toolchainCommand(
        workspaceRoot,
        subject.workspace.configuredTools ?? noConfiguredTools,
        rustdocTargets.has(target),
        nextest,
        nonShellNames,
      ),
    ),
    ...(target === "test" && settings.affectedTests === true
      ? [probe(testModeCommand(workspaceRoot))]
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

/**
 * The inputs that stand in for the other members' manifests under `hakari`, on every
 * target that reads a digest: the
 * hack crate's manifest and the configuration file of cargo-hakari, as file
 * inputs from the repository root. A member reaches the hack crate's folder
 * through its edge already; the manifest is named directly as well, so that
 * it is in the key of a member whose dependency on the hack crate is
 * missing, until the drift check reports that.
 */
function hackCrateInputs(settings: InputSettings, readsDigest: boolean): Input[] {
  if (!readsDigest || settings.hakari === undefined) {
    return [];
  }
  return [
    `{workspaceRoot}/${settings.hakari.hackManifest}`,
    `{workspaceRoot}/${settings.hakari.configFile}`,
  ];
}

/**
 * The key under which {@link InputContext.outsideCrateInputs} holds a
 * project's inputs: the manifest of its crate, or for a workspace project
 * without one, the root manifest of its workspace, whose `doc` builds every
 * member.
 */
export function wholeWorkspaceKey(subject: Pick<InputSubject, "pkg" | "workspace">): string {
  return subject.pkg?.manifest_path ?? join(subject.workspace.report.workspace_root, "Cargo.toml");
}

/**
 * Whether a target that depends on the lockfile task holds the digests of
 * every member of its workspace rather than its crate's own: `doc`, which builds every
 * member, a workspace project without a crate, and every such target under
 * the `cargo` and `workspace-build` strategies, which build each crate with
 * the features of the whole workspace. Under `hakari`, the others hold their crate's own.
 */
// @mara implements REQ-EXTERNAL-DEPS
export function holdsEveryDigest(
  target: InferredTargetName,
  subject: Pick<InputSubject, "pkg">,
  settings: Pick<InputSettings, "featureUnification">,
): boolean {
  return target === "doc" || subject.pkg === undefined || settings.featureUnification !== "hakari";
}

/**
 * `inputs` without those that `held` holds already: an entry equal to one
 * of `held`, and an `env` or `runtime` entry whose variable or command
 * `held` names, so that what the crate's own inputs hold, through its path
 * dependencies or a redirection, is not named again.
 */
function withoutHeldInputs(inputs: readonly Input[], held: readonly Input[]): Input[] {
  const entries = new Set(held.map((input) => JSON.stringify(input)));
  return withoutRepeatedAdditions(inputs, held).filter(
    (input) => !entries.has(JSON.stringify(input)),
  );
}

/** The targets whose cargo command runs rustdoc: `doc`, and `test` for doctests. */
const rustdocTargets: ReadonlySet<InferredTargetName> = new Set(["doc", "test"]);

/**
 * The files of the context that cargo runs in: each `rust-toolchain.toml`,
 * `rust-toolchain`, `.cargo/config.toml` and `.cargo/config` in the folders
 * above the project's, up to the repository root. Those in the project's own
 * folder are among its files, and the workspace's root manifest is in its
 * named input. The files that a configuration's `include` adds count too.
 * Each is named by its path, whether or not it exists, so that
 * adding one changes the key. They stay out of the named input: cargo takes
 * them from the folder it starts in, not from a dependency's.
 *
 * @param own Whether the files in the project's own folder count too.
 */
function workspaceFiles(subject: InputSubject, repositoryRoot: string, own = false): string[] {
  const files: string[] = [];
  // The files that a configuration's `include` adds, inside the repository.
  for (const included of subject.workspace.configIncludes ?? []) {
    const path = repositoryPath(repositoryRoot, included);
    if (path !== undefined && path !== "") {
      files.push(`{workspaceRoot}/${path}`);
    }
  }
  for (const folder of [...(own ? [subject.root] : []), ...foldersAbove(subject.root)]) {
    files.push(...workspaceFileNames.map((name) => fromRoot(folder, name)));
  }
  return files;
}

/**
 * The manifests of the workspace's other members inside the repository,
 * which the `cargo` and `workspace-build` strategies make inputs of every
 * member.
 */
function memberManifestInputs(subject: InputSubject, context: InputContext): string[] {
  const own = subject.pkg?.manifest_path;
  return memberManifests(subject.workspace, context.repositoryRoot, own);
}

/**
 * The manifests of the workspace's members as `{workspaceRoot}` paths, those
 * inside the repository only, because Nx hashes no file outside it; sorted,
 * and without `except`.
 */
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

/**
 * The configuration of the tool the target runs: clippy's for `lint`,
 * rustfmt's for `fmt-check` and `fmt`, in each folder above the crate's, and
 * the workspace's `.config/nextest.toml` for a `test` that nextest runs.
 */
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
  if (!names) {
    return [];
  }
  const inputs: Input[] = foldersAbove(subject.root).flatMap((folder) =>
    names.map((name) => fromRoot(folder, name)),
  );
  const tool = target === "lint" ? "clippy" : "rustfmt";
  const links = subject.pkg && subject.workspace.linkedToolConfigs?.get(subject.pkg.manifest_path);
  for (const link of links ?? []) {
    if (link.tool !== tool) {
      continue;
    }
    if (link.target !== undefined) {
      inputs.push(`{workspaceRoot}/${escapeGlob(link.target)}`);
    }
    // Nx can reuse the link's hash after an edit to its destination, even
    // without the daemon. Read through the link on each cache lookup.
    if (target !== "fmt") {
      const command = scriptInputCommand(join(__dirname, "print-tool-config.js"), link.file);
      inputs.push({ runtime: recordedInput(subject.root, target, command) });
    }
  }
  return inputs;
}

/**
 * The external dependencies of the crate. A target that depends on the workspace's lockfile task
 * hashes digests among that task's outputs: those of every member where
 * {@link holdsEveryDigest} says so, otherwise the crate's own, through a
 * `dependentTasksOutputFiles` input, with an `env` input for
 * `NX_RUST_RUN_ID`, which a run that excludes task dependencies sets to a
 * new value. It has no
 * `Cargo.lock` as a file input: Nx hashes such an input before the run
 * starts, before the lockfile task can update the file.
 *
 * A target that is not cached, `bench` and `run`, or `build` and `doc`
 * where the plugin leaves them uncached, does not depend on the lockfile
 * task. Its inputs only decide what `nx affected` selects, so it names the
 * workspace's `Cargo.lock`, read also where Git ignores it, as `audit` and
 * `update` do.
 *
 * `fmt` and `fmt-check` have neither: `cargo fmt` reads no lockfile.
 */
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

/**
 * The inputs of the lockfile task, which only
 * decide what `nx affected` selects, since the task is not cached: the
 * workspace's `Cargo.lock`, read also where Git ignores it, its root
 * manifest, the manifests of its members and of the path packages they
 * reach inside the repository, the workspace files that apply in the
 * workspace root, where the task's cargo runs, and the plugin's input
 * ({@link pluginVersionInput}). The files are named from the repository
 * root, because a pattern under the workspace project's root misses the
 * files of the crate projects nested in it.
 */
// @mara implements ADR-LOCKFILE-TASK
export function lockfileInputs(subject: InputSubject, context: InputContext): Input[] {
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
    pluginVersionInput(context.plugin),
  ];
}

/**
 * One `env` input per variable that applies to the target:
 * the fixed list, `CARGO_BUILD_WARNINGS` on the targets that compile, and
 * `CLIPPY_CONF_DIR` on `lint`, whose value alone this hashes: the
 * configuration file in its folder, and in each folder that Cargo's `[env]`
 * names for it, reaches the key through {@link clippyConfigurationCommand}. The variables whose names start with
 * `CARGO_PROFILE_` or `CARGO_TARGET_` are covered separately in {@link targetInputs}.
 */
export function environmentInputs(target: InferredTargetName): InputDefinition[] {
  const names: string[] = [...environmentVariables];
  if (compilingTargets.has(target)) {
    names.push("CARGO_BUILD_WARNINGS");
  }
  if (target === "lint") {
    names.push("CLIPPY_CONF_DIR");
  }
  return names.map((env) => ({ env }));
}

/**
 * The command of the toolchain input, one shell per task's key (`REQ-TOOLCHAIN-KEY`). In
 * the workspace root, where the plugin's cargo
 * commands run, it prints:
 *
 * - what `rustc -Vv` writes, as rustup or `PATH` resolve it there with the
 *   task's environment: the toolchain of the task's cargo, and the compiler
 *   that cargo runs where no setting names another;
 * - where a setting names another compiler, what that compiler's `-Vv`
 *   writes: the one that `RUSTC` in the task's environment names, else
 *   `CARGO_BUILD_RUSTC`, else `build.rustc` of Cargo's configuration as
 *   graph creation read it, which may name two (`configuredTools`);
 * - with `rustdoc`, for the targets that run it, the same for the rustdoc
 *   that `RUSTDOC`, `CARGO_BUILD_RUSTDOC` or `build.rustdoc` names;
 * - every variable of the task's environment whose name starts with
 *   `CARGO_PROFILE_` or `CARGO_TARGET_`, with its value, sorted, apart from
 *   `CARGO_TARGET_DIR`, which says where the artifacts go and not what they
 *   are (`REQ-ENV-ALLOWLIST`). Those two families are open ended, with a
 *   profile's or a triple's name in each variable, so no list of `env`
 *   inputs can name them;
 * - on a `test` that nextest runs, what `cargo nextest --version` writes in
 *   the workspace root, as cargo finds nextest there with the task's
 *   environment, or `cargo-nextest: not found` where it fails, so that
 *   another version of nextest, or none, changes the key, and every
 *   variable whose name starts with `NEXTEST_`, with its value, sorted in
 *   with the others: they choose nextest's profile or change what its run
 *   does, and no list names them all either.
 *
 * A named program runs as cargo runs it: a path with a `/` from the
 * workspace root, which is also cargo's folder, and a bare name through
 * `PATH`. Where nothing names a compiler or a rustdoc, the command prints
 * what it printed before these settings counted, so those keys stay the
 * same: Nx keys a runtime input on what it prints, not on its text. Nx runs the command through `sh -c` in
 * the repository root, with the task's dotenv files loaded.
 *
 * rustup may not install a toolchain for it (`ADR-GRAPH-NO-TOOLCHAIN-INSTALL`).
 * When a version query fails, as for a pinned toolchain that is not
 * installed, for a named compiler that does not exist or for an empty
 * `RUSTC`, on which cargo fails too, or when the folder is missing, the
 * command prints a random value in its place, new at each evaluation, so
 * that no result stored under the key is ever restored and the task runs
 * as plain cargo would. The command always
 * ends with status 0; Nx keys a task on what a runtime input prints
 * whatever its status.
 *
 * @param workspaceRoot The workspace's root folder, relative to the repository root.
 * @param tools What `build.rustc` and `build.rustdoc` name in the workspace root.
 * @param rustdoc Whether the target's cargo command runs rustdoc.
 * @param nextest Whether nextest runs the target's tests; without it the
 *   command omits nextest's variables and version.
 * @param nonShellNames Names that dash can drop. Nx hashes each `env` value
 *   but a rename with the same value also matters to Cargo. Include a digest
 *   of the sorted names without interpolating them into the shell script.
 */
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
    // In a subshell before the toolchain's versions, whose `cd` stays in
    // effect for the rest of the command.
    ...(nextest
      ? [
          `( cd ${shellQuote(folder)} && ${versionCommand("cargo nextest", "--version")} ) || echo 'cargo-nextest: not found'`,
        ]
      : []),
    `{ cd ${shellQuote(folder)} && ${versions.join(" && ")} || ${unrepeatableValue}; }`,
    ...(nonShellNames.length === 0
      ? []
      : [`echo names ${createHash("sha256").update(JSON.stringify(nonShellNames)).digest("hex")}`]),
    variablesCommand(nextest ? "^(CARGO_(PROFILE|TARGET)_|NEXTEST_)" : "^CARGO_(PROFILE|TARGET)_"),
    "true",
  ].join("; ");
}

/**
 * Shell text that prints each variable of the environment whose name
 * matches the extended regular expression `pattern`, apart from
 * `CARGO_TARGET_DIR`, as one line `NAME=value`, sorted bytewise. It reads the variables with POSIX awk's
 * `ENVIRON`, so that a value holds whatever it holds: a line of `env`'s
 * output cannot tell the continuation of a multi-line value from another
 * variable, which let the end of such a value leave the key and a variable
 * of another name enter it. In a name or value that holds a backslash or a
 * line break, a backslash becomes `\\` and a line break `\n`, so that each
 * variable keeps one line and two environments never print the same text;
 * any other line is what `env` printed, so that those keys stay the same.
 * After the last variable it prints the line {@link variablesEnd}, since
 * Nx trims the whitespace at the end of what a runtime input prints, which
 * would otherwise take a trailing space off the last value. Where awk fails, the text prints a value
 * that no other evaluation prints ({@link unrepeatableValue}), as the
 * toolchain's versions do.
 */
/** The line after the variables of the toolchain command ({@link variablesCommand}). */
export const variablesEnd = "end of variables";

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

/**
 * Shell text that prints the `-Vv` of the program that `variable`, else
 * `CARGO_BUILD_<variable>`, else Cargo's configuration names, and nothing
 * where none names one. A variable that is set but empty counts as it is,
 * so the query fails, as cargo does.
 */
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

/**
 * The version of a program, given as shell text, `-Vv` unless `flag` names
 * another, without rustup installing a toolchain for it.
 */
function versionCommand(program: string, flag = "-Vv"): string {
  return `RUSTUP_AUTO_INSTALL=0 ${program} ${flag} 2>/dev/null`;
}

/**
 * The plugin's script that prints the triples that cargo builds for and its
 * artifact directory (`print-artifact-folders.ts`), compiled beside this
 * module.
 */
const artifactFoldersScript = join(__dirname, "..", "cargo", "print-artifact-folders.js");

/**
 * The command of the artifact input of a cached `build` and `doc`, one per
 * workspace: the plugin's own script prints
 * the triples that cargo will build for in the workspace root without
 * `--target`, read with the function that graph creation uses, and the
 * artifact directory that cargo reports there, as the outputs name it,
 * both with the task's environment. The key thereby follows the folders
 * that the task's cargo will write to, also where the graph that the Nx
 * daemon keeps is older than a change to a configuration file that Nx does
 * not watch, such as the Cargo home's, and where a dotenv file that Nx loads
 * only for the task moves the artifact directory; the outputs still name
 * the graph's folders, and the executor then fails the task before cargo
 * runs (`taskInvocation` in `task.ts`).
 *
 * The command names Node, the script and the workspace root, relative to
 * the repository root where Nx runs it, by paths that reach no key: Nx keys
 * a task on what a runtime input prints and not on its command, and the
 * script prints no path of the checkout, so checkouts in other folders
 * share the keys. Where the script cannot run,
 * as for a plugin that Nx loads from its TypeScript source, or cargo fails,
 * as for a pinned toolchain that is not installed, the command prints a
 * line that says so and a random value, new at each evaluation, so that no
 * result stored under the key is ever restored ({@link scriptInputCommand}),
 * and the executor says why when the task runs. It always ends with status
 * 0, like {@link toolchainCommand}.
 *
 * @param workspaceRoot The workspace's root folder, relative to the repository root.
 */
export function artifactFoldersCommand(
  workspaceRoot: string,
  script = artifactFoldersScript,
): string {
  return scriptInputCommand(script, workspaceRoot);
}

/**
 * The plugin's script that prints the test mode (`print-test-mode.ts`),
 * compiled beside the executors.
 */
const testModeScript = join(__dirname, "..", "executors", "print-test-mode.js");

/**
 * The command of the test mode input of a `test` in a workspace that uses
 * selection (`REQ-TEST-MODE-KEY`): the plugin's own script
 * prints `full`, `affected:<baseline commits>`, or a line that names an
 * invalid `NX_RUST_TEST_MODE`, from the task's environment and
 * cargo-affected's database in the workspace root, read without writing to
 * it and without starting cargo-affected. Nx runs it in the repository
 * root with the task's environment, afresh for every task of every run, and the test
 * executor decides the mode by
 * the same rule. Like {@link artifactFoldersCommand}, it names Node, the
 * script and the workspace root by paths that reach no key, and where the
 * script cannot run, as for a plugin that Nx loads from its TypeScript
 * source, it prints a line that says so and a random value, new at each
 * evaluation, so that no stored result is restored
 * ({@link scriptInputCommand}). It always ends with status 0.
 *
 * @param workspaceRoot The workspace's root folder, relative to the repository root.
 */
// @mara implements REQ-TEST-MODE-KEY
// @mara implements ADR-ONE-TEST-TARGET
export function testModeCommand(workspaceRoot: string, script = testModeScript): string {
  return scriptInputCommand(script, workspaceRoot);
}

/**
 * The root executor's npm node, where Nx has one, or an empty list.
 * Every inferred target has this input. On
 * an uncached target it only decides what `nx affected` selects: an upgrade
 * of the plugin selects the target, and a change to the JS lockfile outside
 * the plugin's package does not, as it would without an
 * `externalDependencies` input.
 */
export function pluginVersionInput(plugin: PluginInput): InputDefinition {
  return {
    externalDependencies:
      plugin.kind !== "uncached" && plugin.packageName ? [plugin.packageName] : [],
  };
}

/** The workspace's root folder relative to the repository root, `.` for the root itself. */
function workspaceFolder(subject: InputSubject, context: InputContext): string {
  return repositoryPath(context.repositoryRoot, subject.workspace.report.workspace_root) || ".";
}

/** The folders above `folder`, from its parent up to the repository root `.`; none for the root. */
function foldersAbove(folder: string): string[] {
  const folders: string[] = [];
  let current = folder;
  while (current !== ".") {
    current = posix.dirname(current);
    folders.push(current);
  }
  return folders;
}

/** `{workspaceRoot}/<folder>/<file>`, without a `.` segment. */
function fromRoot(folder: string, file: string): string {
  return folder === "." ? `{workspaceRoot}/${file}` : `{workspaceRoot}/${folder}/${file}`;
}

/** The path relative to the repository root, or `undefined` outside it. */
function repositoryPath(repositoryRoot: string, path: string): string | undefined {
  const inside = relative(repositoryRoot, path);
  return inside === ".." || inside.startsWith("../") || posix.isAbsolute(inside)
    ? undefined
    : inside;
}

function shellQuote(value: string): string {
  return `'${value.split("'").join(`'"'"'`)}'`;
}
