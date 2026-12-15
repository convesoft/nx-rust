import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parse } from "smol-toml";
import { isRecord } from "../../common";

export interface EnclosingWorkspace {
  manifest: string;
  exclude: string[];
}

/** Nearest ancestor `Cargo.toml` with a `[workspace]` table, or `undefined`. */
// @mara implements REQ-CRATE-GENERATORS
export function enclosingWorkspace(folder: string): EnclosingWorkspace | undefined {
  for (let above = dirname(folder); ; above = dirname(above)) {
    const manifest = join(above, "Cargo.toml");
    const workspace = existsSync(manifest) ? readWorkspaceTable(manifest) : undefined;
    if (workspace !== undefined) {
      const exclude = Array.isArray(workspace.exclude)
        ? workspace.exclude.filter((entry): entry is string => typeof entry === "string")
        : [];
      return { manifest, exclude };
    }
    if (dirname(above) === above) {
      return undefined;
    }
  }
}

/** First `[workspace] exclude` path entry (non-glob) covering `folder`, or `undefined`. */
export function excludingEntry(workspace: EnclosingWorkspace, folder: string): string | undefined {
  const root = dirname(workspace.manifest);
  return workspace.exclude.find((entry) => {
    const path = relative(join(root, entry), folder);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  });
}

function readWorkspaceTable(manifest: string): Record<string, unknown> | undefined {
  try {
    const workspace = parse(readFileSync(manifest, "utf8")).workspace;
    return isRecord(workspace) ? workspace : undefined;
  } catch {
    return undefined;
  }
}
