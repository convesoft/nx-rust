import { readCachedProjectGraph } from "@nx/devkit";
import type { ProjectGraph, ProjectGraphDependency, Tree } from "@nx/devkit";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { VersionActions } from "nx/release";
import type { CargoDependency } from "../cargo/metadata";
import { formatList, pushMap } from "../common";
import { cargoMetadataOf } from "../graph/collisions";
import { realPath } from "../graph/real-path";
import {
  crateVersion,
  packageVersionPath,
  parseManifest,
  ReleaseError,
  tableName,
  workspaceVersion,
  workspaceVersionPath,
} from "./manifests";
import {
  blockers,
  memberEntries,
  outsideDestination,
  readDocument,
  readTreeText,
  type Requirement,
  requirementsOn,
  treePath,
} from "./places";
import { type ReleaseCrate, releaseRepository, type ReleaseRepository } from "./repository";
import { requirementChange } from "./requirements";
import { replaceStrings, type StringEdit, TomlEditError } from "./toml-edit";
import { type LockfileRun, staleLockfiles, updateVersionedLockfiles } from "./version-lockfiles";

interface Rewrite {
  requirement: Requirement;
  crate: ReleaseCrate;
  to: string;
}

interface Run extends LockfileRun {
  projects: Set<string>;
  versioned: Set<string>;
  rewrites: Rewrite[];
  named: Set<string>;
  dependentsChecked: boolean;
}

const configured = new Map<string, CargoVersionActions>();
const runs = new WeakMap<Tree, Run>();
let latestRun: Run | undefined;
let runGraph: ProjectGraph | undefined;
let runRepository: ReleaseRepository | undefined;

// @mara implements REQ-RELEASE
// @mara implements ADR-RELEASE-DEPENDENTS
export default class CargoVersionActions extends VersionActions {
  validManifestFilenames = ["Cargo.toml"];
  excludeManifestsFromFormatting = true;

  private pendingLines: string[] = [];

  constructor(...args: ConstructorParameters<typeof VersionActions>) {
    super(...args);
    configured.set(this.projectGraphNode.name, this);
  }

  async init(tree: Tree): Promise<void> {
    const crate = this.crate();
    if (this.finalConfigForProject.currentVersionResolver === "registry") {
      throw new ReleaseError(
        `The project "${this.projectGraphNode.name}" reads its current version from a registry ("currentVersionResolver": "registry"), which nx-rust does not support. Set "currentVersionResolver" to "disk", the default, which reads the version from ${crate.manifest}, or to "git-tag" in the release configuration of nx.json.`,
      );
    }
    this.currentVersion(tree);
    this.manifestsToUpdate = [
      {
        manifestPath: crate.manifest,
        preserveLocalDependencyProtocols:
          this.finalConfigForProject.preserveLocalDependencyProtocols,
      },
    ];
  }

  async validate(tree: Tree): Promise<void> {
    runOf(tree).projects.add(this.projectGraphNode.name);
    const repository = this.repository(tree);
    const crate = this.releaseCrate(repository);
    if (crateVersion(readDocument(tree, repository, crate.manifest)).kind !== "inherited") {
      return;
    }
    const sharing = inheritingCrates(tree, repository, crate);
    const group = this.releaseGroup;
    const reasons: string[] = [];
    if (group.projectsRelationship !== "fixed") {
      reasons.push(`the release group "${group.name}" is ${group.projectsRelationship}`);
    }
    const byGroup = new Map<string, string[]>();
    for (const other of sharing) {
      const otherGroup = groupOf(other.project);
      if (other.project === undefined) {
        reasons.push(`${other.name} has no Nx project`);
      } else if (otherGroup === undefined) {
        reasons.push(`${other.name} is in no release group`);
      } else {
        pushMap(byGroup, otherGroup, other.name);
      }
    }
    if (byGroup.size > 1) {
      reasons.push(
        formatList(
          [...byGroup].map(
            ([name, crates]) =>
              `${formatList(crates)} ${crates.length === 1 ? "is" : "are"} in the release group "${name}"`,
          ),
        ),
      );
    }
    if (reasons.length > 0) {
      throw new ReleaseError(
        `The crates ${formatList(sharing.map((other) => other.name))} of the Cargo workspace ${crate.workspace.rootManifest} inherit version.workspace = true, so they share the one version in [workspace.package], and nx release version has to version them together, but ${formatList(reasons)}. Put all of them into one release group with "projectsRelationship": "fixed" in nx.json.`,
      );
    }
  }

  async readCurrentVersionFromSourceManifest(
    tree: Tree,
  ): Promise<{ currentVersion: string; manifestPath: string } | null> {
    return this.currentVersion(tree);
  }

  async readCurrentVersionFromRegistry(): Promise<null> {
    return null;
  }

  async readDependencies(
    tree: Tree,
    projectGraph: ProjectGraph,
  ): Promise<ProjectGraphDependency[]> {
    runGraph = projectGraph;
    const repository = this.repository(tree);
    const crate = this.releaseCrate(repository);
    const targets = new Set<string>();
    for (const dependency of crate.dependencies) {
      if (dependency.kind === "dev" || dependency.path === undefined) {
        continue;
      }
      const target = repository.crateAt(dependency.path);
      if (target?.project === undefined || target === crate || targets.has(target.project)) {
        continue;
      }
      // Cargo reports `*` even when an entry writes no version; inspect the manifest to tell.
      if (dependency.req !== "*" || writesRequirement(tree, repository, crate, dependency)) {
        targets.add(target.project);
      }
    }
    return [...targets].map((target) => ({
      source: this.projectGraphNode.name,
      target,
      type: "static",
    }));
  }

  async readCurrentVersionOfDependency(
    tree: Tree,
    projectGraph: ProjectGraph,
    dependencyProjectName: string,
  ): Promise<{ currentVersion: string | null; dependencyCollection: string | null }> {
    runGraph ??= projectGraph;
    const repository = this.repository(tree);
    const crate = this.releaseCrate(repository);
    const target = repository.crateOfProject(dependencyProjectName);
    if (target !== undefined) {
      for (const entry of memberEntries(tree, repository, crate)) {
        if (
          (entry.kind === "normal" || entry.kind === "build") &&
          entry.folder === target.folder &&
          entry.requirement !== undefined
        ) {
          return { currentVersion: entry.requirement, dependencyCollection: tableName(entry) };
        }
      }
    }
    return { currentVersion: null, dependencyCollection: null };
  }

  async calculateNewVersion(
    currentVersion: string | null,
    newVersionInput: string,
    newVersionInputReason: string,
    newVersionInputReasonData: Record<string, unknown>,
    preid: string,
  ): Promise<{ newVersion: string; logText: string }> {
    const result = await super.calculateNewVersion(
      currentVersion,
      newVersionInput,
      newVersionInputReason,
      newVersionInputReasonData,
      preid,
    );
    const run = latestRun;
    if (
      newVersionInputReason === "DEPENDENCY_ACROSS_GROUPS_WAS_BUMPED" &&
      run !== undefined &&
      runGraph !== undefined &&
      !run.named.has(this.projectGraphNode.name)
    ) {
      run.named.add(this.projectGraphNode.name);
      this.pendingLines = graphBumpLines(
        this.projectGraphNode.name,
        this.releaseGroup.name,
        run.versioned,
        runGraph,
        runRepository,
      );
    }
    return result;
  }

  async updateProjectVersion(tree: Tree, newVersion: string): Promise<string[]> {
    const run = runOf(tree);
    const repository = this.repository(tree);
    const crate = this.releaseCrate(repository);
    const edits = new Map<string, StringEdit[]>();
    const lines: string[] = this.pendingLines;
    this.pendingLines = [];
    if (crateVersion(readDocument(tree, repository, crate.manifest)).kind === "inherited") {
      const rootManifest = crate.workspace.rootManifest;
      checkVersionedTogether(run.projects, crate, inheritingCrates(tree, repository, crate));
      // Nx may bump a crate twice in a run; the last version wins.
      if (workspaceVersion(readDocument(tree, repository, rootManifest)) === newVersion) {
        lines.push(`✍️  New version ${newVersion} is in [workspace.package] in ${rootManifest}`);
      } else {
        pushMap(edits, rootManifest, { path: workspaceVersionPath, value: newVersion });
        lines.push(
          `✍️  New version ${newVersion} written to [workspace.package] in ${rootManifest}`,
        );
      }
    } else {
      pushMap(edits, crate.manifest, { path: packageVersionPath, value: newVersion });
      lines.push(`✍️  New version ${newVersion} written to manifest: ${crate.manifest}`);
    }

    const failures: string[] = [];
    const rewrites: Rewrite[] = [];
    for (const requirement of requirementsOn(tree, repository, crate)) {
      const place = `${requirement.file} [${requirement.table}]`;
      const change = requirementChange(
        requirement.requirement,
        newVersion,
        this.preservesMatchingRequirements(requirement),
      );
      if (change.kind === "rewrite" && !requirement.inRepository) {
        failures.push(
          `- "${requirement.requirement}" in ${place}, which lies outside the repository, where nx release version writes nothing; it has to become "${change.requirement}"`,
        );
      } else if (change.kind === "rewrite") {
        pushMap(edits, requirement.file, {
          path: requirement.versionPath,
          value: change.requirement,
        });
        rewrites.push({ requirement, crate, to: change.requirement });
        lines.push(
          `✍️  Updated the requirement on ${crate.name} in ${place} from "${requirement.requirement}" to "${change.requirement}"`,
        );
      } else if (change.kind === "keep-other") {
        lines.push(
          `Kept the requirement "${requirement.requirement}" on ${crate.name} in ${place}: ${newVersion} matches it, and nx-rust rewrites bare, ^, ~ and = requirements only`,
        );
      } else if (change.kind === "fail") {
        failures.push(
          `- "${requirement.requirement}" in ${place}${change.leaves ? "" : `, of which nx-rust cannot tell whether it accepts ${newVersion}`}`,
        );
      }
    }
    const blocking = blockers(tree, repository, crate, newVersion);
    const { lockfiles, unreadable } = staleLockfiles(tree, repository, run, crate, [
      ...edits.keys(),
    ]);
    const files = [...new Set([...edits.keys(), ...lockfiles.keys()])];
    const outside = files.flatMap((file) => {
      const destination = outsideDestination(tree.root, file);
      return destination === undefined ? [] : [`- ${file} leads to ${destination}`];
    });
    const unwritable = files.filter(
      (file) =>
        outsideDestination(tree.root, file) === undefined && !writable(join(tree.root, file)),
    );
    const sections: string[] = [];
    const addSection = (items: readonly string[], head: string, tail?: string) => {
      if (items.length > 0) {
        sections.push([head, ...items, ...(tail === undefined ? [] : [tail])].join("\n"));
      }
    };
    const oneFailure = failures.length === 1;
    addSection(
      failures,
      `The new version ${newVersion} of ${crate.name} leaves ${oneFailure ? "a requirement" : "requirements"} on it that nx release version cannot rewrite, because only a bare, ^, ~ or = requirement inside the repository can be rewritten without inventing bounds:`,
      `Change ${oneFailure ? "it" : "each of them"} so that it accepts ${newVersion}, or into a bare, ^, ~ or = requirement, and run nx release version again.`,
    );
    addSection(
      blocking,
      `nx release version cannot give ${crate.name} the new version ${newVersion} while:`,
    );
    addSection(
      outside,
      `The new version ${newVersion} of ${crate.name} changes files that symbolic links lead outside the repository, where nx release version writes nothing:`,
      "Change the versions there by hand, or put the files themselves into the repository, and run nx release version again.",
    );
    const oneUnreadable = unreadable.length === 1;
    addSection(
      unreadable,
      `nx release version cannot read the Cargo.lock of ${oneUnreadable ? "a Cargo workspace" : "Cargo workspaces"}, which it needs to tell whether the new version ${newVersion} of ${crate.name} makes ${oneUnreadable ? "it" : "them"} stale and to bring ${oneUnreadable ? "it" : "them"} up to date:`,
      `Make ${oneUnreadable ? "it" : "them"} readable and valid, and run the command again.`,
    );
    if (unwritable.length > 0) {
      sections.push(
        `nx release version cannot write ${formatList(unwritable)}, which the new version ${newVersion} of ${crate.name} changes: make ${unwritable.length === 1 ? "it" : "them"} writable and run the command again.`,
      );
    }
    if (sections.length > 0) {
      throw new ReleaseError([...sections, "No file has been changed."].join("\n\n"));
    }

    // Write at the symlink target's path so Nx stages and skips formatting the real file.
    for (const [file, fileEdits] of edits) {
      const path = treePath(tree.root, file);
      tree.write(path, editedFile(tree, file, fileEdits));
      if (!this.manifestsToUpdate.some((update) => update.manifestPath === path)) {
        this.manifestsToUpdate.push({
          manifestPath: path,
          preserveLocalDependencyProtocols:
            this.finalConfigForProject.preserveLocalDependencyProtocols,
        });
      }
      run.written.add(path);
    }
    run.versioned.add(this.projectGraphNode.name);
    run.rewrites.push(...rewrites);
    for (const [lockfile, workspace] of lockfiles) {
      run.lockfiles.set(lockfile, workspace);
    }
    return lines;
  }

  async updateProjectDependencies(tree: Tree): Promise<string[]> {
    const run = runOf(tree);
    if (!run.dependentsChecked) {
      run.dependentsChecked = true;
      checkDependentsVersioned(tree, this.repository(tree), run.rewrites, run.versioned);
    }
    return [];
  }

  private crate(): { manifest: string; workspaceManifest: string; packageName: string } {
    const cargo = cargoMetadataOf(this.projectGraphNode.data);
    if (cargo?.packageName === undefined) {
      throw new ReleaseError(
        `The project "${this.projectGraphNode.name}" uses nx-rust's version actions, but it is no crate: ${
          cargo === undefined
            ? `nx-rust created no crate project in ${this.projectGraphNode.data.root}`
            : `it is the workspace project of ${cargo.manifest}, which has no [package] table and so no version`
        }. Leave it out of the release groups in nx.json.`,
      );
    }
    return {
      manifest: cargo.manifest,
      workspaceManifest: cargo.workspaceManifest,
      packageName: cargo.packageName,
    };
  }

  private currentVersion(tree: Tree): { currentVersion: string; manifestPath: string } {
    const crate = this.crate();
    const version = crateVersion(parseManifest(readTreeText(tree, crate.manifest), crate.manifest));
    if (version.kind === "own") {
      return { currentVersion: version.version, manifestPath: crate.manifest };
    }
    if (version.kind === "missing") {
      throw new ReleaseError(
        `The crate ${crate.packageName} has no version in ${crate.manifest}, so nx release version cannot version it; cargo takes it as 0.0.0. Give its [package] table a version, such as version = "0.1.0", or leave the project "${this.projectGraphNode.name}" out of the release groups in nx.json.`,
      );
    }
    const inherited = workspaceVersion(
      parseManifest(readTreeText(tree, crate.workspaceManifest), crate.workspaceManifest),
    );
    if (inherited === undefined) {
      throw new ReleaseError(
        `The crate ${crate.packageName} inherits its version from [workspace.package] in ${crate.workspaceManifest}, which sets none, so nx release version cannot version it. Set version in [workspace.package] of ${crate.workspaceManifest}, or leave the project "${this.projectGraphNode.name}" out of the release groups in nx.json.`,
      );
    }
    return { currentVersion: inherited, manifestPath: crate.workspaceManifest };
  }

  private repository(tree: Tree): ReleaseRepository {
    runGraph ??= readCachedProjectGraph();
    runRepository = releaseRepository(tree.root, runGraph);
    return runRepository;
  }

  private releaseCrate(repository: ReleaseRepository): ReleaseCrate {
    const crate = repository.crateOfProject(this.projectGraphNode.name);
    if (crate === undefined) {
      throw new ReleaseError(
        `cargo metadata reports no crate for the project "${this.projectGraphNode.name}" (${this.crate().manifest}), so the project graph is out of date: run nx reset and the command again.`,
      );
    }
    return crate;
  }

  private preservesMatchingRequirements(requirement: Requirement): boolean {
    const holder = requirement.holder?.project;
    const setting =
      holder === undefined
        ? undefined
        : configured.get(holder)?.finalConfigForProject.preserveMatchingDependencyRanges;
    const value = setting ?? this.finalConfigForProject.preserveMatchingDependencyRanges ?? true;
    return Array.isArray(value) ? value.length > 0 : value === true;
  }
}

export async function afterAllProjectsVersioned(
  cwd: string,
  options: { dryRun?: boolean },
): Promise<{ changedFiles: string[]; deletedFiles: string[] }> {
  return updateVersionedLockfiles(latestRun, cwd, options);
}

function runOf(tree: Tree): Run {
  let run = runs.get(tree);
  if (run === undefined) {
    run = {
      projects: new Set(),
      versioned: new Set(),
      rewrites: [],
      named: new Set(),
      dependentsChecked: false,
      lockfiles: new Map(),
      written: new Set(),
      lockfileStates: new Map(),
    };
    runs.set(tree, run);
  }
  latestRun = run;
  return run;
}

function groupOf(project: string | undefined): string | undefined {
  return project === undefined ? undefined : configured.get(project)?.releaseGroup.name;
}

function checkVersionedTogether(
  projects: ReadonlySet<string>,
  crate: ReleaseCrate,
  sharing: readonly ReleaseCrate[],
): void {
  const left = sharing.filter(
    (other) => other.project === undefined || !projects.has(other.project),
  );
  if (left.length > 0) {
    const versioned = sharing.filter((other) => !left.includes(other));
    throw new ReleaseError(
      `nx release version would version ${formatList(versioned.map((other) => other.name))} but not ${formatList(left.map((other) => other.name))}, although they inherit version.workspace = true from ${crate.workspace.rootManifest} and share one version. Nx adds a crate to a run as a dependent of a crate in another release group without the rest of its group: run the command for their whole release group as well, such as with --groups naming it, or without --projects and --groups.`,
    );
  }
}

function graphBumpLines(
  project: string,
  group: string,
  versioned: ReadonlySet<string>,
  graph: ProjectGraph,
  repository: ReleaseRepository | undefined,
): string[] {
  const bumpedGroups = new Set([...versioned].map(groupOf));
  const edges = (graph.dependencies[project] ?? []).filter((edge) => {
    const target = groupOf(edge.target);
    return target !== undefined && target !== group && bumpedGroups.has(target);
  });
  if (edges.length === 0) {
    return [
      `⚠️  Nx bumps the fixed release group "${group}" as a whole, because ${project} has an edge in the project graph to a project of a release group that it bumped before; nx-rust's guide lists this as a known limit of Nx release.`,
    ];
  }
  return [...new Set(edges.map((edge) => edge.target))].map(
    (target) =>
      `⚠️  Nx bumps the fixed release group "${group}" as a whole, because the project graph has an edge from ${project} to ${target}, whose release group "${groupOf(target)}" it bumped before. ${edgeInCargo(repository, project, target)} nx-rust's guide lists this as a known limit of Nx release.`,
  );
}

function edgeInCargo(
  repository: ReleaseRepository | undefined,
  source: string,
  target: string,
): string {
  const from = repository?.crateOfProject(source);
  const to = repository?.crateOfProject(target);
  if (from === undefined || to === undefined) {
    return "";
  }
  const uses = from.dependencies.filter(
    (dependency) => dependency.path !== undefined && realPath(dependency.path) === to.folder,
  );
  if (uses.length === 0) {
    return `In Cargo, ${from.name} names ${to.name} in no dependency: nx-rust adds the edge for the cache key, as through a crate without a project or a [patch].`;
  }
  const kinds = [
    ...new Set(
      uses.map((dependency) =>
        dependency.kind === "dev"
          ? "a dev-dependency"
          : `a ${dependency.kind === "build" ? "build" : "normal"} dependency`,
      ),
    ),
  ];
  return `In Cargo, ${from.name} depends on ${to.name} through ${formatList(kinds)}.`;
}

function checkDependentsVersioned(
  tree: Tree,
  repository: ReleaseRepository,
  rewrites: readonly Rewrite[],
  versioned: ReadonlySet<string>,
): void {
  const lines = new Set<string>();
  for (const { requirement, crate, to } of rewrites) {
    if (
      requirement.kind !== "normal" &&
      requirement.kind !== "build" &&
      requirement.kind !== "workspace"
    ) {
      continue;
    }
    const holders =
      requirement.kind === "workspace"
        ? requirement.workspace.crates.filter((member) =>
            memberEntries(tree, repository, member).some(
              (entry) =>
                (entry.kind === "normal" || entry.kind === "build") &&
                entry.entry.workspace === true &&
                entry.key === requirement.key,
            ),
          )
        : requirement.holder === undefined
          ? []
          : [requirement.holder];
    for (const holder of holders) {
      const group = groupOf(holder.project);
      if (holder.project === undefined || group === undefined || versioned.has(holder.project)) {
        continue;
      }
      lines.add(
        `- ${holder.name}, in the release group "${group}": its requirement on ${crate.name} in ${requirement.file} [${requirement.table}] becomes "${to}", but Nx gives ${holder.name} no new version`,
      );
    }
  }
  if (lines.size > 0) {
    throw new ReleaseError(
      [
        "nx release version would rewrite requirements of crates in the release on crates that it bumps, without bumping those crates:",
        ...lines,
        "Release each of them in the same run: give it a bump of its own, through a version plan or a conventional commit, or name a version on the command line, which applies to every crate of the run. Nx bumps no crate of an independent group for a dependency in a fixed group. No file has been changed.",
      ].join("\n"),
    );
  }
}

function writesRequirement(
  tree: Tree,
  repository: ReleaseRepository,
  crate: ReleaseCrate,
  dependency: CargoDependency,
): boolean {
  const kind = dependency.kind === "build" ? "build" : "normal";
  const key = dependency.rename ?? dependency.name;
  const folder = realPath(dependency.path ?? "");
  const entries = memberEntries(tree, repository, crate).filter(
    (entry) => entry.kind === kind && entry.key === key && entry.folder === folder,
  );
  if (entries.length === 0) {
    throw new ReleaseError(
      `cargo reports that ${crate.name} depends on the crate in ${dependency.path} as ${key}, but nx release version finds no such entry in ${crate.manifest} to tell whether it writes a version requirement. Run nx reset and the command again; if this stays, report the manifest to nx-rust.`,
    );
  }
  return entries.some((entry) => entry.requirement !== undefined);
}

function inheritingCrates(
  tree: Tree,
  repository: ReleaseRepository,
  crate: ReleaseCrate,
): ReleaseCrate[] {
  return crate.workspace.crates.filter(
    (other) =>
      other === crate ||
      crateVersion(readDocument(tree, repository, other.manifest)).kind === "inherited",
  );
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function editedFile(tree: Tree, file: string, edits: readonly StringEdit[]): string {
  const text = readTreeText(tree, file);
  try {
    return replaceStrings(text, edits);
  } catch (error) {
    if (!(error instanceof TomlEditError)) {
      throw error;
    }
    throw new ReleaseError(
      `nx release version could not change the version strings in ${file} without changing anything else of it: ${error.message}. No file has been changed; change the versions by hand, and report the file to nx-rust.`,
    );
  }
}
