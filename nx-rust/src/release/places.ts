import type { Tree } from "@nx/devkit";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CargoDependency } from "../cargo/metadata";
import { satisfies } from "../cargo/version-req";
import { errorCode, isRecord } from "../common";
import { leavesFolder, physicalPath, realPath } from "../graph/real-path";
import {
  dependencyEntries,
  type DependencyEntry,
  parseManifest,
  parsePackageSpec,
  patchEntries,
  profileSpecs,
  ReleaseError,
  replaceEntries,
  tableName,
  type TomlTable,
} from "./manifests";
import {
  type ReleaseCrate,
  type ReleaseRepository,
  type ReleaseWorkspace,
  repositoryPath,
} from "./repository";

export interface Requirement {
  file: string;
  inRepository: boolean;
  table: string;
  versionPath: string[];
  requirement: string;
  kind: "normal" | "dev" | "build" | "workspace" | "patch";
  key: string;
  workspace: ReleaseWorkspace;
  holder?: ReleaseCrate;
}

// @mara implements REQ-RELEASE
export function requirementsOn(
  tree: Tree,
  repository: ReleaseRepository,
  crate: ReleaseCrate,
): Requirement[] {
  const requirements: Requirement[] = [];
  const add = (
    file: string,
    base: string,
    workspace: ReleaseWorkspace,
    entry: { path: string[]; key: string; entry: TomlTable },
    kind: Requirement["kind"],
    holder?: ReleaseCrate,
  ) => {
    const { path, version } = entry.entry;
    if (typeof path !== "string" || typeof version !== "string") {
      return;
    }
    if (realPath(resolve(base, path)) !== crate.folder) {
      return;
    }
    requirements.push({
      file,
      inRepository: !isOutside(file),
      table: tableName({ path: entry.path }),
      versionPath: [...entry.path, "version"],
      requirement: version,
      kind,
      key: entry.key,
      workspace,
      holder,
    });
  };
  const crates = repository.workspaces.flatMap((workspace) => workspace.crates);
  for (const workspace of repository.workspaces) {
    const manifests = [
      workspace.rootManifest,
      ...workspace.crates
        .map((member) => member.manifest)
        .filter((manifest) => !isOutside(manifest)),
    ];
    for (const manifest of new Set(manifests)) {
      const document = readDocument(tree, repository, manifest);
      const base = dirname(join(repository.root, manifest));
      const holder = crates.find((candidate) => candidate.manifest === manifest);
      for (const entry of dependencyEntries(document)) {
        add(
          manifest,
          base,
          workspace,
          entry,
          entry.kind,
          entry.kind === "workspace" ? undefined : holder,
        );
      }
      // Cargo ignores [patch] in member manifests.
      if (manifest === workspace.rootManifest) {
        for (const entry of patchEntries(document)) {
          add(manifest, base, workspace, entry, "patch");
        }
      }
    }
  }
  const seenConfig = new Set<string>();
  for (const workspace of repository.workspaces) {
    for (const file of workspace.configFiles) {
      if (seenConfig.has(file)) {
        continue;
      }
      seenConfig.add(file);
      const relativeFile = repositoryPath(repository.root, file);
      const document = readDocument(tree, repository, relativeFile);
      for (const entry of patchEntries(document)) {
        add(
          isOutside(relativeFile) ? file : relativeFile,
          dirname(dirname(file)),
          workspace,
          entry,
          "patch",
        );
      }
    }
  }
  return requirements;
}

export function blockers(
  tree: Tree,
  repository: ReleaseRepository,
  crate: ReleaseCrate,
  newVersion: string,
): string[] {
  const lines: string[] = [];
  const names = (spec: { url?: string; name: string } | undefined) =>
    spec !== undefined &&
    spec.name === crate.name &&
    (spec.url === undefined ||
      (/^(path\+)?file:\/\//.test(spec.url) &&
        realPath(fileURLToPath(spec.url.replace(/^path\+/, ""))) === crate.folder));
  const matchedBefore = (version: string) => satisfies(`=${version}`, crate.version) === true;
  const matchesNew = (version: string) => satisfies(`=${version}`, newVersion) === true;

  for (const workspace of repository.workspaces) {
    const files = [
      {
        file: workspace.rootManifest,
        base: dirname(join(repository.root, workspace.rootManifest)),
      },
      ...workspace.configFiles.map((file) => ({
        file: repositoryPath(repository.root, file),
        base: dirname(dirname(file)),
      })),
    ];
    const root = readDocument(tree, repository, workspace.rootManifest);
    for (const { spec, entry } of replaceEntries(root)) {
      const parsed = parsePackageSpec(spec);
      if (
        typeof entry.path === "string" &&
        realPath(resolve(repository.root, dirname(workspace.rootManifest), entry.path)) ===
          crate.folder &&
        (parsed?.version === undefined || !matchesNew(parsed.version))
      ) {
        lines.push(
          `- [replace] "${spec}" in ${workspace.rootManifest} replaces a package with the folder of ${crate.name}, and cargo takes a replacement only with the version that it replaces, which ${newVersion} is not: write it as a [patch] entry, which nx release version keeps up to date, or leave ${crate.name} out of the release`,
        );
      }
    }
    for (const { file, base } of files) {
      const document = readDocument(tree, repository, file);
      for (const patch of patchEntries(document)) {
        const path = patch.entry.path;
        if (typeof path !== "string" || realPath(resolve(base, path)) !== crate.folder) {
          continue;
        }
        const patched = typeof patch.entry.package === "string" ? patch.entry.package : patch.key;
        for (const member of workspace.crates) {
          for (const dependency of member.dependencies) {
            if (
              dependency.source !== null &&
              dependency.path === undefined &&
              dependency.name === crate.name &&
              patched === crate.name &&
              patchApplies(tree, repository, workspace, member, patch.source, dependency) &&
              satisfies(dependency.req, crate.version) === true &&
              satisfies(dependency.req, newVersion) !== true
            ) {
              lines.push(
                `- the requirement "${dependency.req}" of ${member.name} on ${crate.name} from ${patch.source}, in ${member.manifest}, which the [patch] entry in ${file} redirects to ${crate.name}'s folder, does not accept ${newVersion}, so cargo would take ${crate.name} from the registry instead: give the dependency a path, which nx release version keeps up to date, or change the requirement so that it accepts ${newVersion}`,
              );
            }
          }
        }
      }
      for (const { profile, spec } of profileSpecs(document)) {
        const parsed = parsePackageSpec(spec);
        if (
          names(parsed) &&
          parsed?.version !== undefined &&
          matchedBefore(parsed.version) &&
          !matchesNew(parsed.version)
        ) {
          lines.push(
            `- [profile.${profile}.package."${spec}"] in ${file} names ${crate.name} ${parsed.version}, which ${newVersion} does not match, so the profile's settings would stop applying to it: write the specification without its version, as [profile.${profile}.package.${crate.name}]`,
          );
        }
      }
    }
  }
  return [...new Set(lines)];
}

function isOutside(path: string): boolean {
  return path === ".." || path.startsWith("../") || path.startsWith("/");
}

export function readDocument(tree: Tree, repository: ReleaseRepository, file: string): TomlTable {
  if (!isOutside(file)) {
    return parseManifest(readTreeText(tree, file), file);
  }
  let text: string;
  try {
    text = readFileSync(file.startsWith("/") ? file : join(repository.root, file), "utf8");
  } catch (error) {
    throw readFailure(file, error);
  }
  return parseManifest(text, file);
}

// Resolve symlinks relative to the real repo root: Nx stages written tree paths, and git tracks a
// symlink separately from its target, so writing through a link path would skip staging the file.
export function treePath(root: string, file: string): string {
  if (isOutside(file)) {
    return file;
  }
  const real = relative(realPath(root), physicalPath(join(root, file)));
  return real === "" || leavesFolder(real) ? file : real.split(sep).join("/");
}

export function readTreeText(tree: Tree, file: string): string {
  const path = treePath(tree.root, file);
  const text = tree.read(path, "utf-8");
  if (text !== null) {
    return text;
  }
  // Tree.read returns null for both missing and unreadable files; stat/read disk to distinguish.
  try {
    readFileSync(join(tree.root, path));
  } catch (error) {
    throw readFailure(file, error);
  }
  throw new ReleaseError(
    `nx release version cannot read ${file} through Nx's tree, although the file can be read. Run nx reset and the command again.`,
  );
}

export function isAbsence(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function readFailure(file: string, error: unknown): ReleaseError {
  return isAbsence(error)
    ? new ReleaseError(
        `${file} does not exist, so nx release version cannot read it. Run nx reset and the command again.`,
      )
    : new ReleaseError(
        `nx release version cannot read ${file}: ${errorMessage(error)}. Make it readable and run the command again.`,
      );
}

// Reads `.message` without `instanceof Error` so cross-realm Node errors under Jest work too.
export function errorMessage(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : String(error);
}

export interface MemberEntry extends DependencyEntry {
  manifest: string;
  folder?: string;
  requirement?: string;
  registry?: string;
}

export function resolveMemberEntries(
  rootManifest: string,
  crateManifest: string,
  root: string,
  read: (file: string) => TomlTable,
): MemberEntry[] {
  const inherited = new Map(
    dependencyEntries(read(rootManifest))
      .filter((entry) => entry.kind === "workspace")
      .map((entry) => [entry.key, entry]),
  );
  return dependencyEntries(read(crateManifest))
    .filter((entry) => entry.kind !== "workspace")
    .map((entry) => {
      const [source, manifest] =
        entry.entry.workspace === true
          ? [inherited.get(entry.key), rootManifest]
          : [entry, crateManifest];
      const { path, version, registry } = source?.entry ?? {};
      return {
        ...entry,
        manifest,
        folder:
          typeof path === "string" ? realPath(resolve(root, dirname(manifest), path)) : undefined,
        requirement: typeof version === "string" ? version : undefined,
        registry: typeof registry === "string" ? registry : undefined,
      };
    });
}

export function memberEntries(
  tree: Tree,
  repository: ReleaseRepository,
  crate: ReleaseCrate,
): MemberEntry[] {
  return resolveMemberEntries(
    crate.workspace.rootManifest,
    crate.manifest,
    repository.root,
    (file) => readDocument(tree, repository, file),
  );
}

export function outsideDestination(root: string, file: string): string | undefined {
  const destination = realPath(join(root, file));
  const inside = relative(realPath(root), destination);
  return inside === "" || !leavesFolder(inside) ? undefined : destination;
}

// Keeps `sparse+` because cargo treats a plain URL and a sparse index as distinct sources.
function sourceKey(source: string): string {
  const kind = /^(registry|sparse|git)\+/.exec(source);
  let url = kind === null ? source : source.slice(kind[0].length);
  const end = url.search(/[?#]/);
  url = (end === -1 ? url : url.slice(0, end)).replace(/\/+$/, "").replace(/\.git$/, "");
  const key = `${kind?.[1] === "sparse" ? "sparse+" : ""}${url}`;
  return key === "https://github.com/rust-lang/crates.io-index" ||
    key === "sparse+https://index.crates.io"
    ? "crates-io"
    : key;
}

function patchApplies(
  tree: Tree,
  repository: ReleaseRepository,
  workspace: ReleaseWorkspace,
  member: ReleaseCrate,
  source: string,
  dependency: CargoDependency,
): boolean {
  const dependencySource = sourceKey(dependency.source ?? "");
  if (source === "crates-io" || source.includes("://")) {
    return sourceKey(source) === dependencySource;
  }
  const index = registryIndex(tree, repository, workspace, source);
  if (index !== undefined && sourceKey(index) === dependencySource) {
    return true;
  }
  const kind = dependency.kind ?? "normal";
  const key = dependency.rename ?? dependency.name;
  return memberEntries(tree, repository, member).some(
    (entry) =>
      entry.kind === kind &&
      entry.key === key &&
      entry.folder === undefined &&
      entry.registry === source,
  );
}

function registryIndex(
  tree: Tree,
  repository: ReleaseRepository,
  workspace: ReleaseWorkspace,
  name: string,
): string | undefined {
  const variable = process.env[`CARGO_REGISTRIES_${name.toUpperCase().replace(/-/g, "_")}_INDEX`];
  if (variable) {
    return variable;
  }
  for (const file of workspace.configFiles) {
    const document = readDocument(tree, repository, repositoryPath(repository.root, file));
    const registry = isRecord(document.registries) ? document.registries[name] : undefined;
    if (isRecord(registry) && typeof registry.index === "string") {
      return registry.index;
    }
  }
  return undefined;
}
