import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";

// Linux's MAXSYMLINKS.
const maximumLinks = 40;

export function toPosix(path: string): string {
  return path.split(sep).join(posix.sep);
}

export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function memoizedRealPath(): (path: string) => string {
  const cache = new Map<string, string>();
  return (path) => {
    let resolved = cache.get(path);
    if (resolved === undefined) {
      resolved = realPath(path);
      cache.set(path, resolved);
    }
    return resolved;
  };
}

// Follows symlinks even for missing targets without collapsing `..` before links
// (unlike Node's JS `realpathSync` / `resolve`).
export function physicalPath(path: string): string {
  return reachedPath(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`, { links: 0 });
}

export function repositoryFolder(
  directory: string,
  repositoryRoot: string,
): { inside: boolean; path: string } {
  const reached = physicalPath(directory);
  const path = relative(realPath(repositoryRoot), reached);
  return path === "" || leavesFolder(path)
    ? { inside: false, path: reached }
    : { inside: true, path };
}

export function folderInside(
  directory: string,
  repositoryRoot: string,
): { path: string; written?: string } | undefined {
  const realRoot = realPath(repositoryRoot);
  const path = relative(realRoot, physicalPath(directory)) || ".";
  if (leavesFolder(path)) {
    return undefined;
  }
  // Only to compare: the folder that the path names as text.
  const asText = resolve(directory);
  const named = [repositoryRoot, realRoot]
    .map((root) => relative(root, asText) || ".")
    .find((inside) => !leavesFolder(inside));
  return named === path ? { path } : { path, written: directory };
}

export function leavesFolder(path: string): boolean {
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/** `path` relative to `folder` when inside (`""` for `folder` itself); else `undefined`. */
export function relativeInside(folder: string, path: string): string | undefined {
  const rel = relative(folder, path);
  return leavesFolder(rel) ? undefined : rel;
}

/** Resolves `segments` from real folder `start`, collecting every symlink traversed (up to MAXSYMLINKS). */
export function resolveSegments(
  start: string,
  segments: readonly string[],
): { real: string; links: string[] } {
  const links: string[] = [];
  const visit = (folder: string, parts: readonly string[]): string => {
    let current = folder;
    for (const part of parts) {
      if (part === "" || part === ".") {
        continue;
      }
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const next = join(current, part);
      const target = links.length < maximumLinks ? readLinkTarget(next) : undefined;
      if (target === undefined) {
        current = next;
        continue;
      }
      links.push(next);
      current = visit(isAbsolute(target) ? sep : current, target.split(sep));
    }
    return current;
  };
  return { real: visit(start, segments), links };
}

function readLinkTarget(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

function reachedPath(path: string, followed: { links: number }): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Missing, or reached through a link that leads to a missing folder.
  }
  const parent = dirname(path);
  if (parent === path) {
    return path;
  }
  const folder = reachedPath(parent, followed);
  // `folder` has its links followed, so joining as text is safe here.
  const reached = join(folder, basename(path));
  if (followed.links >= maximumLinks) {
    return reached;
  }
  const target = readLinkTarget(reached);
  if (target === undefined) {
    return reached;
  }
  followed.links += 1;
  // Not `resolve`, which would take a `..` in the link as text.
  const relativeTo = folder.endsWith(sep) ? folder : `${folder}${sep}`;
  return reachedPath(isAbsolute(target) ? target : `${relativeTo}${target}`, followed);
}
