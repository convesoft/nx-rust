import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { compareText } from "../common";
import type { CargoWorkspace } from "./discovery";
import { realPath, relativeInside, resolveSegments, toPosix } from "./real-path";
import { filesNxSees } from "./visibility";
import { reportMembers } from "./workspace-index";

export interface LinkedFile {
  /** The link, relative to the repository. */
  file: string;
  /** The links that it leads through and the file at the end, where Nx sees them. */
  targets: string[];
  /** The content at graph creation, where the graph depends on it. */
  digest?: string;
}

const toolchainFiles = ["rust-toolchain.toml", "rust-toolchain"];

/**
 * Finds the links among the Cargo configuration, toolchain files and member
 * manifests of each workspace. Nx can keep the hash of a link after an edit to
 * the file behind it. Ignored links get the warning about unhashed
 * configuration instead.
 */
// @mara implements REQ-INPUT-FILES
export async function collectLinkedFiles(
  workspaces: readonly CargoWorkspace[],
  repositoryRoot: string,
): Promise<void> {
  const root = realPath(repositoryRoot);
  const inside = (path: string) => {
    const file = relativeInside(root, path);
    return file === undefined ? [] : [toPosix(file)];
  };
  const found = new Map<CargoWorkspace, (LinkedFile & { digest: string })[]>();
  for (const workspace of workspaces) {
    const linked: (LinkedFile & { digest: string })[] = [];
    for (const path of namedFiles(workspace, repositoryRoot)) {
      const file = relativeInside(repositoryRoot, path);
      if (file === undefined) continue;
      const { real, links } = resolveSegments(root, file.split(sep));
      if (links.length === 0) continue;
      const digest = contentDigest(path);
      if (digest === undefined) continue;
      const targets = [...links, real].flatMap(inside).filter((target) => target !== toPosix(file));
      linked.push({ file: toPosix(file), targets, digest });
    }
    found.set(workspace, linked);
  }
  const files = [...found.values()].flat().flatMap(({ file, targets }) => [file, ...targets]);
  const visible = await filesNxSees(repositoryRoot, [...new Set(files)]);
  for (const [workspace, linked] of found) {
    workspace.linkedFiles = linked
      .filter(({ file }) => visible.has(file))
      .map((link) => ({ ...link, targets: link.targets.filter((target) => visible.has(target)) }))
      .sort((a, b) => compareText(a.file, b.file));
  }
}

function contentDigest(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    // Missing, a folder or unreadable.
    return undefined;
  }
}

function namedFiles(workspace: CargoWorkspace, repositoryRoot: string): Set<string> {
  const manifests = [
    join(workspace.report.workspace_root, "Cargo.toml"),
    ...reportMembers(workspace.report).map((pkg) => pkg.manifest_path),
  ];
  const files = new Set([...manifests, ...workspace.configFiles.map(({ file }) => file)]);
  // rustup takes the nearest file above the folder that cargo runs in.
  for (
    let folder = workspace.report.workspace_root;
    relativeInside(repositoryRoot, folder) !== undefined;
    folder = dirname(folder)
  ) {
    toolchainFiles.forEach((name) => files.add(join(folder, name)));
    if (dirname(folder) === folder) break;
  }
  return files;
}
