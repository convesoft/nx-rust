import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pushMap } from "../common";
import type { CargoPackage } from "../cargo/metadata";
import { CargoWorkspace, describeWorkspaces } from "./discovery";
import { leavesFolder, memoizedRealPath, physicalPath, relativeInside } from "./real-path";
import { filesNxSees } from "./visibility";

const names = {
  rustfmt: [".rustfmt.toml", "rustfmt.toml"],
  clippy: [".clippy.toml", "clippy.toml"],
};
type Tool = keyof typeof names;
type RealPath = (path: string) => string;
type PackagesByFolder = ReadonlyMap<string, CargoPackage>;
type ClippyConsumers = Map<CargoPackage, { pkg: CargoPackage; dev: boolean }[]>;

export interface LinkedToolConfig {
  tool: Tool;
  file: string;
  target?: string;
}

// Both tools prefer the dot file in the nearest folder.
function lookIn(folder: string, tool: Tool): string | undefined {
  for (const name of names[tool]) {
    const path = join(folder, name);
    try {
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
        return path;
      }
    } catch {
      // Clippy skips a failed lookup (e.g. a symlink loop). rustfmt stops.
      if (tool === "rustfmt") {
        return "stop";
      }
    }
  }
  return undefined;
}

function foldersAbove(root: string): string[] {
  const folders: string[] = [];
  for (let folder = root; dirname(folder) !== folder;) {
    folders.push((folder = dirname(folder)));
  }
  return folders;
}

function selectedConfiguration(root: string, tool: Tool, real: RealPath) {
  const folders = foldersAbove(root);
  if (tool === "rustfmt") {
    folders.push(...rustfmtUserFolders(process.env));
  }
  let fallback: string | undefined;
  for (const folder of folders) {
    const found = lookIn(folder, tool);
    if (found !== undefined) {
      fallback = found === "stop" ? undefined : found;
      break;
    }
  }
  const known = new Map<string, string | undefined>();
  function nearest(folder: string): string | undefined {
    if (!known.has(folder)) {
      const file = lookIn(folder, tool) ?? (folder === root ? fallback : nearest(dirname(folder)));
      known.set(folder, file === "stop" ? undefined : file);
    }
    return known.get(folder);
  }
  return (path: string) => {
    const folder = real(dirname(path));
    return leavesFolder(relative(root, folder)) ? undefined : nearest(folder);
  };
}

// rustfmt tries HOME then the user config dir after ancestors; on macOS it ignores XDG_CONFIG_HOME.
function rustfmtUserFolders(env: NodeJS.ProcessEnv): string[] {
  let home: string | undefined = env.HOME || undefined;
  if (home === undefined) {
    try {
      home = userInfo().homedir || undefined;
    } catch {
      // No passwd entry.
    }
  }
  const xdg = env.XDG_CONFIG_HOME;
  const configuration =
    process.platform === "darwin"
      ? home && join(home, "Library", "Application Support")
      : xdg && isAbsolute(xdg)
        ? xdg
        : home && join(home, ".config");
  return [...(home ? [home] : []), ...(configuration ? [join(configuration, "rustfmt")] : [])];
}

function selectedFiles(workspaces: CargoWorkspace[], root: string, tool: Tool, real: RealPath) {
  const select = selectedConfiguration(root, tool, real);
  const selected = new Map<string, Map<CargoPackage, CargoWorkspace>>();
  for (const workspace of workspaces) {
    if (tool === "clippy" && workspace.clippyFolders?.length) {
      continue;
    }
    for (const pkg of workspace.members) {
      const paths =
        tool === "clippy"
          ? [pkg.manifest_path]
          : pkg.targets.map((target) => target.src_path ?? pkg.manifest_path);
      for (const path of paths) {
        const file = select(path);
        if (file === undefined) {
          continue;
        }
        // Resolve linked folders, but keep the name Nx uses to hash a file symlink.
        const shown = relativeInside(root, join(real(dirname(file)), basename(file))) ?? file;
        let crates = selected.get(shown);
        if (crates === undefined) {
          selected.set(shown, (crates = new Map()));
        }
        crates.set(pkg, workspace);
      }
    }
  }
  return selected;
}

// Nx assigns a file to the deepest project containing it; named inputs reach dependencies' files.
function crateDependents(workspaces: CargoWorkspace[], real: RealPath): Map<string, string[]> {
  const members = workspaces.flatMap((workspace) =>
    workspace.members.map((pkg) => ({ folder: real(dirname(pkg.manifest_path)), pkg })),
  );
  const dependents = new Map<string, string[]>(members.map(({ folder }) => [folder, []]));
  for (const { folder, pkg } of members) {
    for (const dependency of pkg.dependencies) {
      if (dependency.path !== undefined) {
        dependents.get(real(dependency.path))?.push(folder);
      }
    }
  }
  return dependents;
}

function cratesHashingFile(file: string, dependents: Map<string, string[]>): Set<string> {
  const owner = foldersAbove(file).find((folder) => dependents.has(folder));
  const covered = new Set(owner === undefined ? [] : [owner]);
  for (const folder of covered) {
    for (const consumer of dependents.get(folder) ?? []) {
      covered.add(consumer);
    }
  }
  return covered;
}

function clippyConsumers(packages: PackagesByFolder, real: RealPath): ClippyConsumers {
  const consumers: ClippyConsumers = new Map();
  for (const pkg of packages.values()) {
    const buildScript = pkg.targets.some((target) => target.kind.includes("custom-build"));
    for (const dependency of pkg.dependencies) {
      if (dependency.path === undefined || (dependency.kind === "build" && !buildScript)) {
        continue;
      }
      const target = packages.get(real(dependency.path));
      if (target !== undefined) {
        pushMap(consumers, target, { pkg, dev: dependency.kind === "dev" });
      }
    }
  }
  return consumers;
}

function recordClippyWarning(
  crates: Map<CargoPackage, CargoWorkspace>,
  consumers: ClippyConsumers,
  message: string,
): void {
  // Cargo runs clippy-driver only for members of the current workspace.
  // A path between two members can still pass through a nonmember.
  for (const workspace of new Set(crates.values())) {
    const always = new Set(workspace.members.filter((pkg) => crates.has(pkg)));
    const devOnly = new Set<CargoPackage>();
    // Follow normal and build edges to any depth; stop at each dev edge (--all-targets only).
    for (const member of always) {
      for (const { pkg, dev } of consumers.get(member) ?? []) {
        (dev ? devOnly : always).add(pkg);
      }
    }
    for (const pkg of workspace.members) {
      if (!always.has(pkg) && !devOnly.has(pkg)) {
        continue;
      }
      const warnings = workspace.lintWarnings.get(pkg.manifest_path) ?? {
        always: [],
        allTargets: [],
      };
      (always.has(pkg) ? warnings.always : warnings.allTargets).push(message);
      workspace.lintWarnings.set(pkg.manifest_path, warnings);
    }
  }
}

async function collectToolConfiguration(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
  config: { tool: "clippy"; packages: PackagesByFolder } | { tool: "rustfmt" },
  describe: (file: string, subject: string, reason: string) => string,
): Promise<string[]> {
  const { tool } = config;
  const real = memoizedRealPath();
  const root = real(repositoryRoot);
  const selected = selectedFiles(workspaces, root, tool, real);
  const links = new Map<string, string>();
  for (const file of selected.keys()) {
    const path = resolve(root, file);
    const target = physicalPath(path);
    if (path !== target) {
      links.set(file, relative(root, target));
    }
  }
  const inside = [...selected.keys(), ...links.values()].filter((file) => !leavesFolder(file));
  const visible = await filesNxSees(repositoryRoot, inside);
  let dependents: Map<string, string[]> | undefined;
  const ownersAndDependents = (file: string) =>
    cratesHashingFile(join(root, file), (dependents ??= crateDependents(workspaces, real)));
  const messages: string[] = [];
  let consumers: ClippyConsumers | undefined;
  for (const [file, crates] of selected) {
    const path = resolve(root, file);
    const seen = visible.has(file);
    const target = links.get(file);
    const destination = target !== undefined && visible.has(target) ? target : undefined;
    const throughTarget = destination === undefined ? undefined : ownersAndDependents(destination);
    let throughFile: Set<string> | undefined;
    let reason = isAbsolute(file)
      ? "The file lies outside the repository."
      : !seen
        ? "Nx ignores this file inside the repository."
        : "This file lies outside the folders of those crates.";
    for (const [pkg, workspace] of crates) {
      const folder = real(dirname(pkg.manifest_path));
      const throughPath =
        seen &&
        (!leavesFolder(relative(dirname(path), folder)) ||
          (throughFile ??= ownersAndDependents(file)).has(folder));
      const covered = throughPath || throughTarget?.has(folder);
      // Track every covered link so nested project ownership or moving ignored links are hashed.
      if (covered && target !== undefined) {
        pushMap(workspace.linkedToolConfigs, pkg.manifest_path, {
          tool,
          file,
          target: destination,
        });
      }
      if (covered) {
        crates.delete(pkg);
      } else if (seen && !leavesFolder(relative(folder, path))) {
        reason = "A nested crate owns this file.";
      }
    }
    if (crates.size === 0) {
      continue;
    }
    const roots = [...new Set(crates.values())].map((workspace) => workspace.root);
    const message = describe(file, describeWorkspaces(roots), reason);
    messages.push(message);
    if (tool === "clippy") {
      recordClippyWarning(crates, (consumers ??= clippyConsumers(config.packages, real)), message);
    } else {
      for (const [pkg, workspace] of crates) {
        const previous = workspace.formattingWarnings.get(pkg.manifest_path);
        workspace.formattingWarnings.set(
          pkg.manifest_path,
          previous ? `${previous}\n${message}` : message,
        );
      }
    }
  }
  return messages;
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function collectClippyConfiguration(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
  packages: PackagesByFolder,
): Promise<string[]> {
  if (process.env.CLIPPY_CONF_DIR !== undefined) {
    return [];
  }
  return collectToolConfiguration(
    workspaces,
    repositoryRoot,
    { tool: "clippy", packages },
    (file, subject, reason) =>
      [
        `nx-rust: Clippy takes its configuration from ${file} for crates in ${subject} unless the task sets CLIPPY_CONF_DIR or Clippy finds a nearer .clippy.toml or clippy.toml.`,
        `${reason} Without CLIPPY_CONF_DIR, Nx can restore a stale lint result for a crate or its consumers after this file changes.`,
        isAbsolute(file)
          ? "Add a clippy.toml to the repository root, set CLIPPY_CONF_DIR or run `nx reset` after each change."
          : "Remove the ignore rule, set CLIPPY_CONF_DIR or run `nx reset` after each change.",
      ].join("\n"),
  );
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function collectRustfmtConfiguration(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): Promise<string[]> {
  return collectToolConfiguration(
    workspaces,
    repositoryRoot,
    { tool: "rustfmt" },
    (file, subject, reason) =>
      [
        `nx-rust: rustfmt takes its configuration from ${file} for source files in ${subject} with no nearer .rustfmt.toml or rustfmt.toml.`,
        `${reason} The fmt-check key can stay the same after a change, so Nx can restore a stale result.`,
        isAbsolute(file)
          ? "Add a rustfmt.toml to the repository root or run `nx reset` after each change. --skip-nx-cache applies only to the current command."
          : "Put the settings in a rustfmt.toml that Nx hashes or run `nx reset` after each change.",
      ].join("\n"),
  );
}
