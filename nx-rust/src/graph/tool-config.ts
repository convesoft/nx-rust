import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { CargoWorkspace, describeWorkspaces } from "./discovery";
import { leavesFolder, realPath } from "./real-path";
import { filesNxSees } from "./visibility";

const names = {
  rustfmt: [".rustfmt.toml", "rustfmt.toml"],
  clippy: [".clippy.toml", "clippy.toml"],
};
type Tool = keyof typeof names;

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
    folder = dirname(folder);
    folders.push(folder);
  }
  return folders;
}

function firstConfiguration(folders: string[], tool: Tool): string | undefined {
  for (const folder of folders) {
    const found = lookIn(folder, tool);
    if (found !== undefined) {
      return found === "stop" ? undefined : found;
    }
  }
  return undefined;
}

// Check shared ancestors once per tool. Only an uncovered source or crate
// inside the repository can reach the fallback file.
function selectedConfiguration(root: string, tool: Tool) {
  const folders = foldersAbove(root);
  if (tool === "rustfmt") {
    folders.push(...rustfmtUserFolders(process.env));
  }
  const fallback = firstConfiguration(folders, tool);
  const known = new Map<string, string | undefined>();
  function nearest(folder: string): string | undefined {
    if (!known.has(folder)) {
      const file = lookIn(folder, tool) ?? (folder === root ? fallback : nearest(dirname(folder)));
      known.set(folder, file === "stop" ? undefined : file);
    }
    return known.get(folder);
  }
  return (path: string) => {
    const folder = realPath(dirname(path));
    return leavesFolder(relative(root, folder)) ? undefined : nearest(folder);
  };
}

// rustfmt tries HOME and then the user's configuration folder after
// searching all ancestors. On macOS it ignores XDG_CONFIG_HOME.
function rustfmtUserFolders(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : userHome();
  const xdg = env.XDG_CONFIG_HOME;
  const configuration =
    process.platform === "darwin"
      ? home === undefined
        ? undefined
        : join(home, "Library", "Application Support")
      : xdg !== undefined && isAbsolute(xdg)
        ? xdg
        : home === undefined
          ? undefined
          : join(home, ".config");
  return [
    ...(home === undefined ? [] : [home]),
    ...(configuration === undefined ? [] : [join(configuration, "rustfmt")]),
  ];
}

function selectedFiles(workspaces: CargoWorkspace[], root: string, tool: Tool) {
  const select = selectedConfiguration(root, tool);
  const selected = new Map<string, Map<CargoPackage, CargoWorkspace>>();
  for (const workspace of workspaces) {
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
        const inside = relative(root, join(realPath(dirname(file)), basename(file)));
        const shown = leavesFolder(inside) ? file : inside;
        const crates = selected.get(shown) ?? new Map<CargoPackage, CargoWorkspace>();
        crates.set(pkg, workspace);
        selected.set(shown, crates);
      }
    }
  }
  return selected;
}

// Nx assigns a file to the deepest project containing it. The crate's
// named input also reaches the files of its dependencies.
function crateDependents(workspaces: CargoWorkspace[]): Map<string, string[]> {
  const members = workspaces.flatMap((workspace) =>
    workspace.members.map((pkg) => ({ folder: realPath(dirname(pkg.manifest_path)), pkg })),
  );
  const dependents = new Map<string, string[]>(members.map(({ folder }) => [folder, []]));
  for (const { folder, pkg } of members) {
    for (const dependency of pkg.dependencies) {
      if (dependency.path !== undefined) {
        dependents.get(realPath(dependency.path))?.push(folder);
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

// Each tool reports the file once at graph creation. Only the affected
// crates repeat the warning, through project metadata outside the key.
async function warnCrates(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
  tool: Tool,
  describe: (file: string, subject: string, reason: string) => string,
): Promise<string[]> {
  const root = realPath(repositoryRoot);
  const selected = selectedFiles(workspaces, root, tool);
  const inside = [...selected.keys()].filter((file) => !isAbsolute(file));
  const visible = await filesNxSees(repositoryRoot, inside);
  let dependents: Map<string, string[]> | undefined;
  const messages: string[] = [];
  for (const [file, crates] of selected) {
    let reason: string;
    if (isAbsolute(file)) {
      reason = "The file lies outside the repository.";
    } else if (!visible.has(file)) {
      reason = "Nx ignores this file inside the repository.";
    } else if (tool === "clippy") {
      continue;
    } else {
      const real = join(root, file);
      reason = "This file lies outside the folders of those crates.";
      let covered: Set<string> | undefined;
      for (const pkg of crates.keys()) {
        const folder = realPath(dirname(pkg.manifest_path));
        // Tool files in the crate's ancestors are explicit workspace inputs.
        if (!leavesFolder(relative(dirname(real), folder))) {
          crates.delete(pkg);
          continue;
        }
        dependents ??= crateDependents(workspaces);
        covered ??= cratesHashingFile(real, dependents);
        if (covered.has(folder)) {
          crates.delete(pkg);
        } else if (!leavesFolder(relative(folder, real))) {
          reason = "A nested crate owns this file.";
        }
      }
      if (crates.size === 0) {
        continue;
      }
    }
    const roots = [...new Set(crates.values())].map((workspace) => workspace.root);
    const message = describe(file, describeWorkspaces(roots), reason);
    messages.push(message);
    for (const [pkg, workspace] of crates) {
      const warnings = tool === "clippy" ? workspace.lintWarnings : workspace.formattingWarnings;
      const previous = warnings.get(pkg.manifest_path);
      warnings.set(pkg.manifest_path, previous ? `${previous}\n${message}` : message);
    }
  }
  return messages;
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function clippyConfigurationWarnings(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): Promise<string[]> {
  // The lint runtime input already hashes explicit selections.
  if (process.env.CLIPPY_CONF_DIR !== undefined) {
    return [];
  }
  return warnCrates(
    workspaces.filter((workspace) => !workspace.clippyFolders?.length),
    repositoryRoot,
    "clippy",
    (file, subject, reason) =>
      [
        `nx-rust: Clippy takes its configuration from ${file} for crates in ${subject} unless the task sets CLIPPY_CONF_DIR or Clippy finds a nearer .clippy.toml or clippy.toml.`,
        isAbsolute(file)
          ? "Without CLIPPY_CONF_DIR, Nx does not hash this file outside the repository. Nx can restore a stale lint result after it changes."
          : `${reason} Without CLIPPY_CONF_DIR, Nx can restore a stale lint result after it changes.`,
        isAbsolute(file)
          ? "Add a clippy.toml to the repository root, set CLIPPY_CONF_DIR or run `nx reset` after each change."
          : "Remove the ignore rule, set CLIPPY_CONF_DIR or run `nx reset` after each change.",
      ].join("\n"),
  );
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function rustfmtConfigurationWarnings(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): Promise<string[]> {
  return warnCrates(workspaces, repositoryRoot, "rustfmt", (file, subject, reason) =>
    [
      `nx-rust: rustfmt takes its configuration from ${file} for source files in ${subject} with no nearer .rustfmt.toml or rustfmt.toml.`,
      `${reason} The fmt-check key can stay the same after a change, so Nx can restore a stale result.`,
      isAbsolute(file)
        ? "Add a rustfmt.toml to the repository root or run `nx reset` after each change. --skip-nx-cache applies only to the current command."
        : "Put the settings in a rustfmt.toml that Nx hashes or run `nx reset` after each change.",
    ].join("\n"),
  );
}

function userHome(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}
