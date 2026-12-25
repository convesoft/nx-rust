import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CargoWorkspace } from "./discovery";
import { physicalPath, realPath, relativeInside, toPosix } from "./real-path";
import { filesNxSees } from "./visibility";
import { reportMembers } from "./workspace-index";

export interface LinkedFile {
  /** The link, relative to the repository. */
  file: string;
  /** What it leads to, relative to the repository, where Nx sees it. */
  target?: string;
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
  const found = new Map<CargoWorkspace, Map<string, string | undefined>>();
  for (const workspace of workspaces) {
    const links = new Map<string, string | undefined>();
    for (const path of namedFiles(workspace, repositoryRoot)) {
      const file = relativeInside(repositoryRoot, path);
      if (file === undefined || !existsSync(path)) continue;
      const target = physicalPath(path);
      if (target !== join(root, file)) links.set(toPosix(file), relativeInside(root, target));
    }
    found.set(workspace, links);
  }
  const files = [...found.values()].flatMap((links) => [...links].flat());
  const visible = await filesNxSees(repositoryRoot, [
    ...new Set(files.filter((file) => file !== undefined).map(toPosix)),
  ]);
  for (const [workspace, links] of found) {
    workspace.linkedFiles = [...links]
      .filter(([file]) => visible.has(file))
      .map(([file, target]) => {
        const shown = target === undefined ? undefined : toPosix(target);
        return shown !== undefined && visible.has(shown) ? { file, target: shown } : { file };
      })
      .sort((a, b) => (a.file < b.file ? -1 : 1));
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
