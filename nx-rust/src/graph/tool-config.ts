import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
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
function reachesFallback(root: string, tool: Tool) {
  const known = new Map<string, boolean>();
  function uncovered(folder: string): boolean {
    const previous = known.get(folder);
    if (previous !== undefined) {
      return previous;
    }
    const result =
      lookIn(folder, tool) === undefined && (folder === root || uncovered(dirname(folder)));
    known.set(folder, result);
    return result;
  }
  return (path: string) => {
    const folder = realPath(dirname(path));
    return !leavesFolder(relative(root, folder)) && uncovered(folder);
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

// Each tool reports the file once at graph creation. Only the affected
// crates repeat the warning, through project metadata outside the key.
function warnCrates(
  workspaces: CargoWorkspace[],
  warnings: "formattingWarnings" | "lintWarnings",
  applies: (pkg: CargoPackage) => boolean,
  describe: (subject: string) => string,
): string[] {
  const concerned = workspaces
    .map((workspace) => ({ workspace, crates: workspace.members.filter(applies) }))
    .filter(({ crates }) => crates.length > 0);
  if (concerned.length === 0) {
    return [];
  }
  const message = describe(describeWorkspaces(concerned.map(({ workspace }) => workspace.root)));
  for (const { workspace, crates } of concerned) {
    for (const pkg of crates) {
      workspace[warnings].set(pkg.manifest_path, message);
    }
  }
  return [message];
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export function clippyConfigurationWarnings(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): string[] {
  // The lint runtime input already hashes explicit selections.
  if (process.env.CLIPPY_CONF_DIR !== undefined) {
    return [];
  }
  const root = realPath(repositoryRoot);
  const file = firstConfiguration(foldersAbove(root), "clippy");
  if (file === undefined) {
    return [];
  }
  const uncovered = reachesFallback(root, "clippy");
  return warnCrates(
    workspaces.filter((workspace) => !workspace.clippyFolders?.length),
    "lintWarnings",
    (pkg) => uncovered(pkg.manifest_path),
    (subject) =>
      [
        `nx-rust: Clippy takes its configuration from ${file} for crates in ${subject} unless the task sets CLIPPY_CONF_DIR or Clippy finds a nearer .clippy.toml or clippy.toml.`,
        "Without CLIPPY_CONF_DIR, Nx does not hash this file outside the repository. Nx can restore a stale lint result after it changes.",
        "Add a clippy.toml to the repository root, set CLIPPY_CONF_DIR or run `nx reset` after each change.",
      ].join("\n"),
  );
}

// @mara implements REQ-DIAGNOSTICS
// @mara implements REQ-INPUT-FILES
export async function rustfmtConfigurationWarnings(
  workspaces: CargoWorkspace[],
  repositoryRoot: string,
): Promise<string[]> {
  const root = realPath(repositoryRoot);
  const file = firstConfiguration(
    [...foldersAbove(root), ...rustfmtUserFolders(process.env)],
    "rustfmt",
  );
  if (file === undefined) {
    return [];
  }
  const real = realPath(file);
  const inside = relative(root, real);
  const shown = leavesFolder(inside) ? undefined : inside;
  const visible = shown !== undefined && (await filesNxSees(repositoryRoot, [shown])).has(shown);
  const uncovered = reachesFallback(root, "rustfmt");
  return warnCrates(
    workspaces,
    "formattingWarnings",
    (pkg) =>
      !(visible && isWithin(realPath(dirname(pkg.manifest_path)), real)) &&
      pkg.targets.some((target) => uncovered(target.src_path ?? pkg.manifest_path)),
    (subject) => {
      const reason =
        shown === undefined
          ? "The file lies outside the repository."
          : visible
            ? "This user file lies outside the folders of those crates."
            : "Nx ignores this file inside the repository.";
      return [
        `nx-rust: rustfmt takes its configuration from ${shown ?? file} for source files in ${subject} with no nearer .rustfmt.toml or rustfmt.toml.`,
        `${reason} The fmt-check key can stay the same after a change, so Nx can restore a stale result.`,
        "Add a rustfmt.toml to the repository root or run `nx reset` after each change. --skip-nx-cache applies only to the current command.",
      ].join("\n");
    },
  );
}

// Whether `path` lies in `folder` or below it, both real paths.
function isWithin(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside !== "" && !leavesFolder(inside);
}

function userHome(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}
