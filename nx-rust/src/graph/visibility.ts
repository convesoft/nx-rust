import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspaceContext } from "../compatibility/nx-bridge";

/** Returns the subset of repository-relative `files` visible to Nx's workspace context. */
export async function filesNxSees(
  workspaceRoot: string,
  files: readonly string[],
): Promise<Set<string>> {
  if (files.length === 0) {
    return new Set();
  }
  const glob = workspaceContextGlob(workspaceRoot);
  return glob === undefined
    ? new Set(files)
    : new Set(await glob(workspaceRoot, files.map(escapeGlob)));
}

/** Returns the subset of repository-relative `folders` visible to Nx (via `Cargo.toml` or any nested file). */
export async function foldersNxSees(
  workspaceRoot: string,
  folders: readonly string[],
): Promise<Set<string>> {
  if (folders.length === 0) {
    return new Set();
  }
  const glob = workspaceContextGlob(workspaceRoot);
  if (glob === undefined) {
    return new Set(folders);
  }
  const prefix = (folder: string) => (folder === "." ? "" : `${escapeGlob(folder)}/`);
  const patterns = folders.map((folder) =>
    existsSync(join(workspaceRoot, folder, "Cargo.toml"))
      ? `${prefix(folder)}Cargo.toml`
      : `${prefix(folder)}**/*`,
  );
  const files = await glob(workspaceRoot, patterns);
  return new Set(
    folders.filter((folder) =>
      files.some((file) => folder === "." || file.startsWith(`${folder}/`)),
    ),
  );
}

type Glob = (workspaceRoot: string, globs: string[]) => Promise<string[]>;

function workspaceContextGlob(workspaceRoot: string): Glob | undefined {
  try {
    return loadWorkspaceContext(workspaceRoot, ["globWithWorkspaceContext"])
      .globWithWorkspaceContext;
  } catch {
    return undefined;
  }
}

export function escapeGlob(path: string): string {
  return path.replace(/[*?[\]{}()!@+\\]/g, "\\$&");
}
