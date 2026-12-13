import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { CargoWorkspace, describeWorkspaces } from "./discovery";
import { leavesFolder, physicalPath, realPath } from "./real-path";
import { filesNxSees } from "./visibility";

const names = {
  rustfmt: [".rustfmt.toml", "rustfmt.toml"],
  clippy: [".clippy.toml", "clippy.toml"],
};
type Tool = keyof typeof names;

export interface LinkedToolConfig {
  tool: Tool;
  file: string;
  /** Only a visible destination can select a project for nx affected. */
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

type ClippyConsumers = Map<CargoPackage, { pkg: CargoPackage; dev: boolean }[]>;

// Cargo runs clippy-driver only for members of the current workspace.
function clippyConsumers(workspaces: CargoWorkspace[]): ClippyConsumers {
  const consumers: ClippyConsumers = new Map();
  for (const workspace of workspaces) {
    const members = new Map(
      workspace.report.packages.map((pkg) => [realPath(dirname(pkg.manifest_path)), pkg]),
    );
    for (const pkg of members.values()) {
      const buildScript = pkg.targets.some((target) => target.kind.includes("custom-build"));
      for (const dependency of pkg.dependencies) {
        if (dependency.path === undefined || (dependency.kind === "build" && !buildScript)) {
          continue;
        }
        const member = members.get(realPath(dependency.path));
        if (member !== undefined) {
          const uses = consumers.get(member) ?? [];
          uses.push({ pkg, dev: dependency.kind === "dev" });
          consumers.set(member, uses);
        }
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
  // Follow normal and build edges to any depth. Only the selected package's
  // own dev dependencies run with --all-targets, so stop at each dev edge.
  const devOnly = new Map<CargoPackage, CargoWorkspace>();
  for (const [member, workspace] of crates) {
    for (const { pkg, dev } of consumers.get(member) ?? []) {
      (dev ? devOnly : crates).set(pkg, workspace);
    }
  }
  for (const [pkg, workspace] of new Map([...devOnly, ...crates])) {
    const warnings = workspace.lintWarnings.get(pkg.manifest_path) ?? {
      always: [],
      allTargets: [],
    };
    (crates.has(pkg) ? warnings.always : warnings.allTargets).push(message);
    workspace.lintWarnings.set(pkg.manifest_path, warnings);
  }
}

// Keep the links for the cache key. Report each uncovered file once at graph
// creation and repeat the warning only on the affected crates' tasks.
async function collectToolConfiguration(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
  tool: Tool,
  describe: (file: string, subject: string, reason: string) => string,
): Promise<string[]> {
  const root = realPath(repositoryRoot);
  const selected = selectedFiles(workspaces, root, tool);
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
    cratesHashingFile(join(root, file), (dependents ??= crateDependents(workspaces)));

  const messages: string[] = [];
  let consumers: ClippyConsumers | undefined;
  for (const [file, crates] of selected) {
    const path = resolve(root, file);
    const seen = visible.has(file);
    const target = links.get(file);
    const destination = target !== undefined && visible.has(target) ? target : undefined;
    const throughTarget = destination === undefined ? undefined : ownersAndDependents(destination);
    let throughFile: Set<string> | undefined;
    let reason = "This file lies outside the folders of those crates.";
    if (isAbsolute(file)) {
      reason = "The file lies outside the repository.";
    } else if (!seen) {
      reason = "Nx ignores this file inside the repository.";
    }
    for (const [pkg, workspace] of crates) {
      const folder = realPath(dirname(pkg.manifest_path));
      // Tool files in the crate's ancestors are explicit workspace inputs.
      const throughPath =
        seen &&
        (!leavesFolder(relative(dirname(path), folder)) ||
          (throughFile ??= ownersAndDependents(file)).has(folder));
      const covered = throughPath || throughTarget?.has(folder);
      // A nested Nx project can own the destination, and an ignored link
      // can move between two unchanged files. Track every link we leave quiet.
      if (covered && target !== undefined) {
        const files = workspace.linkedToolConfigs.get(pkg.manifest_path) ?? [];
        files.push({ tool, file, target: destination });
        workspace.linkedToolConfigs.set(pkg.manifest_path, files);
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
      recordClippyWarning(crates, (consumers ??= clippyConsumers(workspaces)), message);
      continue;
    }
    for (const [pkg, workspace] of crates) {
      const warnings = workspace.formattingWarnings;
      const previous = warnings.get(pkg.manifest_path);
      warnings.set(pkg.manifest_path, previous ? `${previous}\n${message}` : message);
    }
  }
  return messages;
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function collectClippyConfiguration(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): Promise<string[]> {
  // The lint runtime input already hashes explicit selections.
  if (process.env.CLIPPY_CONF_DIR !== undefined) {
    return [];
  }
  return collectToolConfiguration(workspaces, repositoryRoot, "clippy", (file, subject, reason) =>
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
  return collectToolConfiguration(workspaces, repositoryRoot, "rustfmt", (file, subject, reason) =>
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
