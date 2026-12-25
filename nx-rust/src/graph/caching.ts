import type { NxJsonConfiguration, TargetConfiguration } from "@nx/devkit";
import { dirname, join, relative, resolve } from "node:path";
import { compareText, isRecord, pushMap } from "../common";
import { type PickedTriples, pickText, unnamedTripleProblem } from "../cargo/target-triples";
import { directoryVariables } from "../cargo/directories";
import {
  foldedFileName,
  namedArtifacts,
  type SharedArtifactNames,
  sharedArtifactNames,
} from "./artifact-names";
import { buildRecordSource, sharedRecordNames } from "./build-records";
import type { DeclaredPattern } from "./declared-files";
import type { ComputationReports } from "./computation-reports";
import {
  type CargoDiscovery,
  type CargoWorkspace,
  describeWorkspaces,
  type ReportedWorkspace,
} from "./discovery";
import { type EntryView, otherEntriesWorkspaces, warnsHere } from "./entries";
import {
  defaultInputSettings,
  Input,
  InputContext,
  InputSettings,
  InputSubject,
  lockfileInputs,
  holdsEveryDigest,
  pluginVersionInput,
  repositoryDefaultInputs,
  targetInputs,
  artifactFoldersCommand,
} from "./inputs";
import { recordedInput } from "./script-input";
import { digestFolder, lockfileDependency } from "./lockfile-task";
import {
  ArtifactDirectory,
  junitPlace,
  targetOutputs,
  uncachedByDesign,
  uncachedReason,
} from "./outputs";
import { napiAddon, napiHeaderFile, napiInputs, napiOutputFiles } from "./napi";
import { wasmInputs, wasmPackageFolder } from "./wasm";
import { crateInputs, findCrateFolders, unseenPathDependencyWarning } from "./path-dependencies";
import { npmInputs } from "./plugin-package";
import { leavesFolder, physicalPath, realPath, repositoryFolder } from "./real-path";
import { redirectedUses } from "./redirected-uses";
import {
  cachedTargets,
  InferredTargetName,
  TargetCargoMetadata,
  targetCargoMetadataKey,
} from "./targets";
import type { WorkspaceStrategy } from "./unification";
import { unignoredDirectoryWarnings } from "./unignored-directories";
import { filesNxSees } from "./visibility";
import {
  discoveredProjectRoots,
  discoveryReports,
  indexPackages,
  reportMembers,
  walkPathFolders,
} from "./workspace-index";

export interface CacheContext extends InputContext {
  napiCliNode: boolean;
  artifactDirectories: ReadonlyMap<string, ArtifactDirectory>;
  warnings: ReadonlyMap<string, readonly string[]>;
  declaredFileProblems: readonly string[];
  declaredPatterns?: readonly DeclaredPattern[];
  withoutLockfileTask?: ReadonlySet<string>;
  sharedRecordNames?: ReturnType<typeof sharedRecordNames>;
  sharedArtifactNames?: SharedArtifactNames;
  strategies?: ReadonlyMap<string, WorkspaceStrategy>;
}

export async function cacheContext(
  discovery: CargoDiscovery,
  nxJson: NxJsonConfiguration | undefined,
  everyProject: readonly string[] = [],
  reports?: ComputationReports,
  view?: EntryView,
  strategies: ReadonlyMap<string, WorkspaceStrategy> = new Map(),
): Promise<CacheContext> {
  const { workspaceRoot } = discovery;
  const redirections = redirectedUses(
    { discovery, projects: [] },
    discoveredProjectRoots(discovery),
  );
  const usesWorkspaceFeatures = (workspace: CargoWorkspace) =>
    workspace.rootManifestHanded && strategies.get(workspace.root)?.featureUnification !== "hakari";
  const [npm, folders, ignored] = await Promise.all([
    npmInputs(workspaceRoot, nxJson),
    findCrateFolders(discovery, redirections),
    ignoredMemberManifests(discovery.workspaces.filter(usesWorkspaceFeatures), workspaceRoot),
  ]);
  const warnings = new Map<string, string[]>();
  const warnWorkspace = (workspace: CargoWorkspace, message: string) => {
    const manifests = new Set([
      ...workspace.members.map((pkg) => pkg.manifest_path),
      `${workspace.report.workspace_root}/Cargo.toml`,
    ]);
    manifests.forEach((manifest) => pushMap(warnings, manifest, message));
  };
  for (const workspace of discovery.workspaces) {
    everyProject.forEach((message) => warnWorkspace(workspace, message));
  }
  const pathDependencyInputs = new Map<string, Input[]>();
  const redirectedInputs = new Map<string, Input[]>();
  const outsideCrateInputs = new Map<string, Input[]>(
    [...folders.outsideWorkspace].map(([key, crates]) => [
      key,
      uniqueInputs(crates.flatMap(crateInputs)),
    ]),
  );
  const repositoryRoot = realPath(workspaceRoot);
  const incompleteInputs = new Map<string, string>();
  const failureOf = (folder: string) =>
    discovery.unreportedPathDependencies.get(resolve(repositoryRoot, folder));
  for (const workspace of discovery.workspaces) {
    const unseen = new Set<string>();
    const where = describeWorkspaces([workspace.root]);
    for (const file of ignored.get(workspace) ?? []) {
      const folder = dirname(file);
      unseen.add(folder);
      warnWorkspace(
        workspace,
        [
          `nx-rust: Nx cannot see the member manifest ${file} of ${where}.`,
          "Changes to the features it requests can leave stale results for any member or the workspace's doc target.",
          "Edits to its source files can also leave stale results for crates that depend on it and for workspace docs.",
          workspace.members.length === 0
            ? `Stop ignoring ${folder}, or add a runtime input to the workspace's doc target in ${workspace.rootManifest} that changes with the member's files.`
            : `Stop ignoring ${folder}, or add a command whose output changes with the member's files to runtimeInputs in [workspace.metadata.nx] of ${workspace.rootManifest}.`,
        ].join(" "),
      );
    }
    for (const dependency of folders.allOutside.get(workspace) ?? []) {
      const failure = failureOf(dependency.folder);
      if (failure?.scope === "workspace") {
        const reason = `Cargo did not report the path dependencies of ${dependency.folder}`;
        incompleteInputs.set(workspace.root, reason);
        warnWorkspace(
          workspace,
          [
            `nx-rust: ${reason} for ${where}.`,
            "Member builds, checks, lint, tests and workspace docs run uncached.",
            "Use `nx run-many` because `nx affected` can miss changes behind this dependency.",
            failure.message,
          ].join("\n"),
        );
      } else if (usesWorkspaceFeatures(workspace) && !dependency.seen) {
        unseen.add(dependency.folder);
        warnWorkspace(workspace, unseenPathDependencyWarning(dependency, { workspace }));
      }
    }
    for (const crate of workspace.members) {
      const dependencies = folders.withoutProject.get(crate.manifest_path) ?? [];
      const leftOut = folders.leftOutEdges.get(crate.manifest_path) ?? [];
      for (const dependency of [...dependencies, ...leftOut]) {
        const failure = failureOf(dependency.folder);
        if (failure?.scope === "path") {
          pushMap(warnings, crate.manifest_path, failure.message);
        }
        if (!dependency.seen && !unseen.has(dependency.folder)) {
          pushMap(
            warnings,
            crate.manifest_path,
            unseenPathDependencyWarning(dependency, {
              crate: crate.name,
              manifest: relative(workspaceRoot, crate.manifest_path),
            }),
          );
        }
      }
      pathDependencyInputs.set(
        crate.manifest_path,
        uniqueInputs(dependencies.flatMap(crateInputs)),
      );
      redirectedInputs.set(crate.manifest_path, uniqueInputs(leftOut.flatMap(crateInputs)));
    }
  }
  const compared: ReportedWorkspace[] = [
    ...discovery.workspaces,
    ...(await otherEntriesWorkspaces(discovery, view, reports)),
  ];
  const reached = new Map(
    compared.map((workspace) => [workspace, physicalPath(workspace.report.target_directory)]),
  );
  const sharers = new Map(
    compared.map((workspace) => [
      workspace,
      compared.filter(
        (other) =>
          other !== workspace && directoryRelation(workspace, other, reached) !== undefined,
      ),
    ]),
  );
  const artifactDirectories = new Map<string, ArtifactDirectory>(
    compared.map((workspace) => {
      const { inside, path } = repositoryFolder(workspace.report.target_directory, workspaceRoot);
      const shared = (sharers.get(workspace) ?? []).length > 0;
      return [workspace.root, { inside, path, shared }];
    }),
  );
  const directoryOf = (workspace: ReportedWorkspace) => {
    const artifacts = artifactDirectories.get(workspace.root);
    return artifacts?.inside === true
      ? artifacts.path
      : (reached.get(workspace) ?? workspace.report.target_directory);
  };
  const directoryWarnings = unignoredDirectoryWarnings(discovery.workspaces, workspaceRoot);
  const withoutLockfileTask = new Set(
    discovery.workspaces.filter((w) => !w.rootManifestHanded).map((w) => w.root),
  );
  const sharedNames = sharedArtifactNames(compared, sharers, directoryOf, workspaceRoot);
  for (const workspace of discovery.workspaces) {
    [
      ...workspace.warnings,
      artifactDirectoryWarning(workspace, artifactDirectories, reached, sharers, directoryOf),
      tripleWarning(workspace, workspaceRoot),
      ...(directoryWarnings.get(workspace) ?? []),
      withoutLockfileTask.has(workspace.root) ? noLockfileTaskWarning(workspace) : undefined,
      ...(strategies.get(workspace.root)?.warnings ?? []),
    ]
      .filter((message): message is string => message !== undefined)
      .forEach((message) => warnWorkspace(workspace, message));
  }
  for (const { message, manifests } of sharedNames.warnings) {
    manifests.forEach((manifest) => pushMap(warnings, manifest, message));
  }
  // Print each warning once, from the first plugin entry that owns a concerned crate.
  const concerned = new Map<string, string[]>();
  for (const [manifest, messages] of warnings) {
    messages.forEach((message) => pushMap(concerned, message, relative(workspaceRoot, manifest)));
  }
  const printed = new Set([...everyProject, ...discovery.warnings]);
  for (const [message, manifests] of concerned) {
    if (!printed.has(message) && (view === undefined || warnsHere(view, manifests))) {
      console.warn(message);
    }
  }
  return {
    repositoryRoot: workspaceRoot,
    ...npm,
    repositoryDefault: repositoryDefaultInputs(nxJson?.namedInputs),
    nonShellNames: Object.keys(process.env)
      .filter(
        (name) => /^(CARGO_(PROFILE|TARGET)_|NEXTEST_)/.test(name) && /[^A-Za-z0-9_]/.test(name),
      )
      .sort(),
    pathDependencyInputs,
    redirectedInputs,
    outsideCrateInputs,
    declaredFileProblems: folders.problems,
    declaredPatterns: folders.patterns,
    pathPackageManifests: pathPackageManifests(discovery),
    artifactDirectories,
    warnings,
    withoutLockfileTask,
    incompleteInputs,
    sharedRecordNames: sharedRecordNames(compared, sharers),
    sharedArtifactNames: sharedNames,
    strategies,
  };
}

// A plugin exclusion leaves the manifest in Nx's file map; only an ignore
// rule removes it from workspace-wide feature inputs.
// @mara implements REQ-DIAGNOSTICS
async function ignoredMemberManifests(workspaces: CargoWorkspace[], root: string) {
  const candidates = new Map<CargoWorkspace, string[]>();
  for (const workspace of workspaces) {
    if (workspace.members.length === workspace.report.workspace_members.length) {
      continue;
    }
    const projectIds = new Set(workspace.members.map((member) => member.id));
    candidates.set(
      workspace,
      reportMembers(workspace.report)
        .filter((pkg) => !projectIds.has(pkg.id))
        .map((pkg) => relative(root, pkg.manifest_path))
        .filter((file) => !leavesFolder(file)),
    );
  }
  const seen = await filesNxSees(root, [...candidates.values()].flat());
  for (const [workspace, files] of candidates) {
    candidates.set(
      workspace,
      files.filter((file) => !seen.has(file)),
    );
  }
  return candidates;
}

function uniqueInputs(inputs: readonly Input[]): Input[] {
  const seen = new Set<string>();
  return inputs.filter((input) => {
    const key = JSON.stringify(input);
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

// @mara implements REQ-DIAGNOSTICS
function noLockfileTaskWarning(workspace: CargoWorkspace): string {
  return `nx-rust: Nx hands the root manifest ${workspace.rootManifest} of ${describeWorkspaces([workspace.root])} to no entry of @convesoft/nx-rust, so the workspace has no project and no lockfile task, which keys its crates' cached targets on their locked dependencies. The build, check, lint and test targets of its crates therefore run uncached; fmt-check stays cached. To cache them, let Nx hand ${workspace.rootManifest} to the plugin: remove what keeps it out, such as the "include" or "exclude" of the plugin's entry in nx.json, .gitignore or .nxignore.`;
}

// @mara implements REQ-EXTERNAL-DEPS
function noLockfileTaskReason(
  name: InferredTargetName,
  subject: CacheSubject,
  context: CacheContext,
): string | undefined {
  return context.withoutLockfileTask?.has(subject.workspace.root) &&
    cachedTargets.has(name) &&
    name !== "fmt-check"
    ? `its Cargo workspace has no lockfile task, because Nx hands the workspace's root manifest ${subject.workspace.rootManifest} to no entry of the plugin, so the plugin cannot key the target on the crate's locked dependencies`
    : undefined;
}

// @mara implements REQ-CACHE-OUTPUTS
function sharedArtifactNameReason(
  name: InferredTargetName,
  subject: CacheSubject,
  context: CacheContext,
): string | undefined {
  const shared = context.sharedArtifactNames;
  if (shared === undefined || subject.pkg === undefined) {
    return undefined;
  }
  return name === "build"
    ? shared.build.get(subject.pkg.manifest_path)
    : name === "test"
      ? shared.test.get(subject.pkg.manifest_path)
      : undefined;
}

export type CacheSubject = InputSubject;

export interface CacheOptions {
  settings: InputSettings;
  targetTables?: (target: InferredTargetName) => readonly TargetConfiguration[];
  lockfileTarget?: string;
  hakariCheckTarget?: string;
}

// @mara implements REQ-NO-RUST-TASK-DEPS
// @mara implements REQ-INPUT-FILES
export function configureCaching(
  targets: Map<InferredTargetName, TargetConfiguration>,
  subject: CacheSubject,
  context: CacheContext,
  options: CacheOptions = { settings: defaultInputSettings },
): void {
  const { settings } = options;
  const artifacts = context.artifactDirectories.get(subject.workspace.root) ?? { inside: false };
  const triples: PickedTriples = subject.workspace.triples ?? { kind: "none" };
  const tripleProblem =
    triples.kind === "unnamed" ? unnamedTripleProblem(triples, context.repositoryRoot) : undefined;
  const place = { artifacts, tripleProblem };
  const workspaceRoot =
    relative(context.repositoryRoot, subject.workspace.report.workspace_root) || ".";
  const members = reportMembers(subject.workspace.report)
    .map(({ name, version }) => ({ name, version }))
    .sort((a, b) => compareText(a.name, b.name));
  const reports =
    settings.testRunner === "nextest" && subject.pkg !== undefined
      ? junitPlace(artifacts, workspaceRoot)
      : undefined;
  const napi = targets.has("napi-build") ? napiAddon(subject, context) : undefined;
  const header =
    targets.has("napi-build") && subject.pkg !== undefined
      ? napiHeaderFile(dirname(subject.pkg.manifest_path), context.repositoryRoot)
      : undefined;
  const lockfile = lockfileDependency(workspaceRoot, options.lockfileTarget ?? "lockfile");
  const hakariCheck =
    settings.featureUnification === "hakari"
      ? lockfileDependency(workspaceRoot, options.hakariCheckTarget ?? "hakari-check")
      : undefined;
  for (const [name, target] of targets) {
    const reason =
      target.cache === true
        ? (uncachedReason(
            name,
            place,
            alwaysNamesTriple([target, ...(options.targetTables?.(name) ?? [])]),
          ) ??
          (context.plugin.kind === "uncached" ? context.plugin.reason : undefined) ??
          noLockfileTaskReason(name, subject, context) ??
          (name !== "fmt-check"
            ? context.incompleteInputs?.get(subject.workspace.root)
            : undefined) ??
          sharedArtifactNameReason(name, subject, context) ??
          (name === "napi-build" && napi?.addon === undefined
            ? "rustc -vV names no host triple in the workspace root, so the plugin cannot name the addon's file among the outputs"
            : undefined))
        : (uncachedByDesign[name] ?? "the plugin does not cache this target");
    target.cache = reason === undefined;
    // Keep declared inputs/outputs authoritative under Nx Cloud and skip IO-tracing PID registration.
    target.ultracache = { mode: "off" };
    const readsDigest = target.cache && cachedTargets.has(name) && name !== "fmt-check";
    const metadata = target.metadata?.[targetCargoMetadataKey] as TargetCargoMetadata | undefined;
    if (metadata !== undefined) {
      if (reason !== undefined) {
        metadata.uncached = reason;
      }
      if (name === "build" || name === "doc") {
        if (triples.kind === "triples") {
          metadata.triples = triples.triples;
        }
        if (tripleProblem !== undefined) {
          metadata.tripleProblem = tripleProblem;
        }
        const configuredPick = pickText(subject.workspace.configuredTriples ?? { kind: "none" });
        if (configuredPick !== "none") {
          metadata.configuredPick = configuredPick;
        }
        if (artifacts.inside) {
          metadata.artifactDirectory = artifacts.path;
        }
        const variables = directoryVariables(process.env);
        if (Object.keys(variables).length > 0) {
          metadata.directoryVariables = variables;
        }
      }
      if (
        (name === "build" || name === "napi-build" || name === "wasm-build") &&
        subject.pkg !== undefined
      ) {
        metadata.records = buildRecordSource(
          subject.pkg,
          context.sharedRecordNames?.get(subject.workspace.root),
          name,
        );
        if (name === "build") {
          metadata.artifactFiles = namedArtifacts(subject.pkg);
        } else {
          const shared = context.sharedArtifactNames?.libraries.get(subject.pkg.manifest_path);
          if (shared !== undefined) {
            metadata.sharedLibrary = shared;
          }
        }
      }
      if (name === "napi-build" && subject.pkg !== undefined) {
        if (napi?.addon !== undefined) {
          metadata.napiAddon = napi.addon;
          metadata.napiHost = napi.host;
        }
        if (header !== undefined) {
          metadata.napiHeaderFile = header;
        }
      }
      if (readsDigest) {
        metadata.digests =
          subject.pkg === undefined
            ? []
            : [{ name: subject.pkg.name, version: subject.pkg.version }];
        if (subject.pkg === undefined || holdsEveryDigest(name, subject, settings)) {
          metadata.everyDigest = true;
        }
      }
      if (name === "lockfile") {
        metadata.members = members;
      }
      if (name === "test" && reports !== undefined) {
        metadata.junitRoot = reports.root;
      }
    }
    if (name === "hakari-check") {
      target.dependsOn = [lockfile];
    } else if (readsDigest) {
      target.dependsOn = [lockfile, ...(hakariCheck === undefined ? [] : [hakariCheck])];
    }
    const baseInputs =
      name === "lockfile"
        ? lockfileInputs(name, subject, context)
        : name === "hakari-check"
          ? [
              ...lockfileInputs(name, subject, context),
              ...(settings.hakari === undefined
                ? []
                : [`{workspaceRoot}/${settings.hakari.configFile}`]),
            ]
          : targetInputs(name, subject, context, settings, readsDigest);
    target.inputs = [
      ...(baseInputs ?? [...(target.inputs ?? []), pluginVersionInput(context.plugin)]),
      ...(target.cache && (name === "build" || name === "doc")
        ? [
            {
              runtime: recordedInput(
                subject.root,
                name,
                "artifact folders",
                artifactFoldersCommand(workspaceRoot),
              ),
            },
          ]
        : []),
      ...(name === "napi-build" ? napiInputs(subject.root, context.napiCliNode, header) : []),
      ...(name === "wasm-build" ? wasmInputs(workspaceRoot, subject.root) : []),
    ];
    target.outputs =
      name === "lockfile"
        ? [`{workspaceRoot}/${digestFolder(workspaceRoot)}`]
        : name === "napi-build"
          ? target.cache && napi !== undefined
            ? napiOutputFiles(napi).map((file) => `{projectRoot}/${file}`)
            : []
          : name === "wasm-build"
            ? target.cache
              ? [`{projectRoot}/${wasmPackageFolder}`]
              : []
            : name === "test"
              ? target.cache && artifacts.inside && reports !== undefined
                ? [`{workspaceRoot}/${reports.root}/{options.junitFolder}/${subject.pkg?.name}.xml`]
                : []
              : targetOutputs(name, subject.pkg, artifacts, target.cache, triples);
    if (name === "test" && reports !== undefined) {
      target.options = { ...target.options, junitFolder: reports.folder };
    }
    if (context.plugin.kind === "option") {
      target.options = { ...target.options, pluginVersion: context.plugin.version };
    }
  }
}

function pathPackageManifests(discovery: CargoDiscovery): Map<string, string[]> {
  const { packages: known, real, folderOf } = indexPackages(discoveryReports(discovery));
  const repositoryRoot = real(discovery.workspaceRoot);
  const result = new Map<string, string[]>();
  for (const workspace of discovery.workspaces) {
    const seeds = [
      ...reportMembers(workspace.report).map(folderOf),
      ...workspace.redirections
        .filter((redirection) => redirection.table !== "paths")
        .map((redirection) => real(redirection.folder)),
    ];
    const root = relative(discovery.workspaceRoot, workspace.report.workspace_root) || ".";
    result.set(
      root,
      walkPathFolders(seeds, known, real)
        .map((folder) => relative(repositoryRoot, join(folder, "Cargo.toml")))
        .filter((path) => path !== "" && !leavesFolder(path))
        .map((path) => `{workspaceRoot}/${path}`)
        .sort(),
    );
  }
  return result;
}

export function projectWarnings(subject: CacheSubject, context: CacheContext): string[] {
  const key = subject.pkg?.manifest_path ?? `${subject.workspace.report.workspace_root}/Cargo.toml`;
  return [...new Set(context.warnings.get(key) ?? [])];
}

function tripleWarning(workspace: CargoWorkspace, repositoryRoot: string): string | undefined {
  const triples = workspace.triples ?? { kind: "none" };
  return triples.kind !== "unnamed"
    ? undefined
    : `nx-rust: ${unnamedTripleProblem(triples, repositoryRoot)}. The build and doc targets of ${describeWorkspaces([workspace.root])} run uncached where their options name no triple, and its other targets stay cached. To cache them, give the triple as the targetTriple option in the options of their target tables, in the crate's or the workspace's Cargo metadata; a triple only in a configuration or on the command line leaves them uncached.`;
}

function alwaysNamesTriple(layers: readonly TargetConfiguration[]): boolean {
  const isTriple = (value: unknown) => typeof value === "string" && value !== "";
  let triple: unknown;
  const configured = new Map<string, unknown>();
  for (const layer of layers) {
    if (isRecord(layer.options) && "targetTriple" in layer.options) {
      triple = layer.options.targetTriple;
    }
    for (const [configuration, options] of Object.entries(layer.configurations ?? {})) {
      if (isRecord(options) && "targetTriple" in options) {
        configured.set(configuration, options.targetTriple);
      }
    }
  }
  return isTriple(triple) && [...configured.values()].every(isTriple);
}

type DirectoryRelation = "same" | "inside" | "around";

// Compares both textual and symlink-resolved folded paths so case/Unicode-insensitive
// or linked directories never silently alias each other's cache entries.
function directoryRelation(
  workspace: ReportedWorkspace,
  other: ReportedWorkspace,
  reached: ReadonlyMap<ReportedWorkspace, string>,
): DirectoryRelation | undefined {
  const spellings = (of: ReportedWorkspace) => {
    const dir = of.report.target_directory;
    return [resolve(dir), reached.get(of) ?? resolve(dir)].map((p) =>
      foldedFileName(p.replace(/\/+$/, "")),
    );
  };
  const relations = spellings(workspace).flatMap((a) =>
    spellings(other).map((b): DirectoryRelation | undefined =>
      a === b
        ? "same"
        : a.startsWith(`${b}/`)
          ? "inside"
          : b.startsWith(`${a}/`)
            ? "around"
            : undefined,
    ),
  );
  return (["same", "inside", "around"] as const).find((relation) => relations.includes(relation));
}

const nestedFirstBuild = `A first build, while these directories do not exist yet, can fail in cargo with "No such file or directory"; run the command again.`;

function artifactDirectoryWarning(
  workspace: CargoWorkspace,
  located: ReadonlyMap<string, ArtifactDirectory>,
  reached: ReadonlyMap<ReportedWorkspace, string>,
  sharers: ReadonlyMap<ReportedWorkspace, readonly ReportedWorkspace[]>,
  directoryOf: (workspace: ReportedWorkspace) => string,
): string | undefined {
  const artifacts = located.get(workspace.root);
  const directory = reached.get(workspace) ?? workspace.report.target_directory;
  const where = describeWorkspaces([workspace.root]);
  const others = sharers.get(workspace) ?? [];
  const relations = others.map((other) => ({
    other,
    relation: directoryRelation(workspace, other, reached),
  }));
  const nested = relations.some(({ relation }) => relation === "inside" || relation === "around");
  const described = relations.map(({ other, relation }) => {
    const otherWhere = describeWorkspaces([other.root]);
    return relation === "same"
      ? `is that of ${otherWhere} as well`
      : relation === "inside"
        ? `lies inside ${directoryOf(other)}, that of ${otherWhere}`
        : `holds ${directoryOf(other)}, that of ${otherWhere}`;
  });
  if (artifacts === undefined || !artifacts.inside) {
    return [
      `nx-rust: Cargo's artifact directory of ${where} is ${directory}, outside the repository, where Nx cannot store files.`,
      `Its build and doc targets run uncached, and its other targets stay cached.`,
      `To cache them, set build.target-dir in a .cargo/config.toml of the workspace to a folder inside the repository, or unset CARGO_TARGET_DIR.`,
      ...(nested ? [`The directory ${described.join(", and ")}.`, nestedFirstBuild] : []),
    ].join(" ");
  }
  if (!artifacts.shared) {
    return undefined;
  }
  if (!nested) {
    return `nx-rust: ${where} shares Cargo's artifact directory ${artifacts.path} with ${others.map((other) => describeWorkspaces([other.root])).join(" and ")}. Its doc target runs uncached, because restoring one workspace's doc folder from the cache would delete the pages of the others; its other targets stay cached. To cache it, give each workspace an artifact directory of its own with build.target-dir in its .cargo/config.toml.`;
  }
  return `nx-rust: Cargo's artifact directory ${artifacts.path} of ${where} ${described.join(", and ")}, so that the folders of a triple or a profile in one can be those of the other. Its doc target runs uncached, because restoring one workspace's doc folder from the cache could delete or replace files of the others; its other targets stay cached. To cache it, give each workspace an artifact directory of its own, none inside another, with build.target-dir in its .cargo/config.toml. ${nestedFirstBuild}`;
}
