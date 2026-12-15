import { type Dirent, existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { compareText } from "../common";

/**
 * Walks a `paths` override folder as Cargo does: follows a symlink on `folder` itself
 * (not below), skips dotfiles/`.git` below `folder` and `target` next to `Cargo.toml`.
 */
// @mara implements REQ-DEPENDENCY-EDGES
export function cratesBelowPathsFolder(folder: string): string[] {
  let start: string;
  try {
    start = realpathSync(folder);
  } catch {
    return [];
  }
  const crates: string[] = [];
  const visit = (current: string) => {
    const name = basename(current);
    if (current !== start && (name.startsWith(".") || existsSync(join(current, ".git")))) {
      return;
    }
    if (name === "target" && existsSync(join(dirname(current), "Cargo.toml"))) {
      return;
    }
    if (existsSync(join(current, "Cargo.toml"))) {
      crates.push(current);
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => compareText(a.name, b.name))) {
      visit(join(current, entry.name));
    }
  };
  visit(start);
  return crates;
}
