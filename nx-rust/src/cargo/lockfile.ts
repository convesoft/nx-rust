import { createHash } from "node:crypto";
import { parse } from "smol-toml";
import { isRecord, pushMap } from "../common";

export interface LockfileEntry {
  name: string;
  version: string;
  source?: string;
  checksum?: string;
  replace?: string;
  dependencies: string[];
}

export interface PackageVersion {
  name: string;
  version: string;
}

export interface Lockfile {
  entries: LockfileEntry[];
}

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockfileError";
  }
}

/** Parses `[[package]]` entries from `Cargo.lock` (including format-1 `[metadata]` checksums). */
export function parseLockfile(text: string): Lockfile {
  let document: Record<string, unknown>;
  try {
    document = parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new LockfileError(`it is no valid TOML: ${(error as Error).message}`);
  }
  const packages = Array.isArray(document.package) ? document.package : [];
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  const entries = packages.map((value, index): LockfileEntry => {
    const table = isRecord(value) ? value : {};
    const name = table.name;
    const version = table.version;
    if (typeof name !== "string" || typeof version !== "string") {
      throw new LockfileError(`its package entry number ${index + 1} has no name or no version`);
    }
    const source = typeof table.source === "string" ? table.source : undefined;
    const ownChecksum = typeof table.checksum === "string" ? table.checksum : undefined;
    const listedChecksum =
      source === undefined ? undefined : metadata[`checksum ${name} ${version} (${source})`];
    const checksum =
      ownChecksum ?? (typeof listedChecksum === "string" ? listedChecksum : undefined);
    return {
      name,
      version,
      ...(source === undefined ? {} : { source }),
      ...(checksum === undefined ? {} : { checksum }),
      ...(typeof table.replace === "string" ? { replace: table.replace } : {}),
      dependencies: Array.isArray(table.dependencies)
        ? table.dependencies.filter(
            (dependency): dependency is string => typeof dependency === "string",
          )
        : [],
    };
  });
  return { entries };
}

/** SHA-256 hex digest over all lockfile entries reachable from `member` (byte-sorted tab lines). */
// @mara implements REQ-EXTERNAL-DEPS
export function memberDigest(lockfile: Lockfile, member: PackageVersion): string {
  const reached = reachedEntries(lockfile, member);
  const lines = reached.map((entry) =>
    [
      entry.name,
      entry.version,
      entry.source ?? "",
      entry.checksum ?? "",
      entry.replace ?? "",
      ...sortedBytewise(entry.dependencies),
    ].join("\t"),
  );
  const hash = createHash("sha256");
  for (const line of sortedBytewise(lines)) {
    hash.update(`${line}\n`, "utf8");
  }
  return hash.digest("hex");
}

/** All lockfile entries reachable from `member` via `dependencies` and `replace`, starting with `member`. */
export function reachedEntries(lockfile: Lockfile, member: PackageVersion): LockfileEntry[] {
  const byName = new Map<string, LockfileEntry[]>();
  for (const entry of lockfile.entries) {
    pushMap(byName, entry.name, entry);
  }
  const start = (byName.get(member.name) ?? []).find(
    (entry) => entry.version === member.version && entry.source === undefined,
  );
  if (start === undefined) {
    throw new LockfileError(`it has no entry for the package ${member.name} ${member.version}`);
  }
  const reached = new Set<LockfileEntry>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const entry = queue.shift() as LockfileEntry;
    const references =
      entry.replace === undefined ? entry.dependencies : [...entry.dependencies, entry.replace];
    for (const reference of references) {
      const target = resolveReference(byName, reference, entry);
      if (!reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return [...reached];
}

// A sourceless reference matching two entries with the same name and version resolves to the path entry.
function resolveReference(
  byName: ReadonlyMap<string, readonly LockfileEntry[]>,
  reference: string,
  from: LockfileEntry,
): LockfileEntry {
  const match = /^(\S+)(?: (\S+))?(?: \((.+)\))?$/.exec(reference);
  if (match === null) {
    throw new LockfileError(
      `the entry ${from.name} ${from.version} names "${reference}", which is no package reference`,
    );
  }
  const [, name, version, source] = match;
  let candidates = (byName.get(name) ?? []).filter(
    (entry) =>
      (version === undefined || entry.version === version) &&
      (source === undefined || matchesSource(source, entry.source)),
  );
  if (candidates.length > 1 && version !== undefined && source === undefined) {
    candidates = candidates.filter((entry) => entry.source === undefined);
  }
  if (candidates.length !== 1) {
    throw new LockfileError(
      `the entry ${from.name} ${from.version} names "${reference}", which ${candidates.length === 0 ? "matches no entry" : "matches several entries"}`,
    );
  }
  return candidates[0];
}

// Cargo can omit the commit from a Git reference. Format 3 leaves '#' in
// branch and tag names unescaped, so only the last '#' separates the commit.
function matchesSource(reference: string, source: string | undefined): boolean {
  if (source === reference) {
    return true;
  }
  if (source === undefined || !reference.startsWith("git+")) {
    return false;
  }
  const commit = source.lastIndexOf("#");
  return commit !== -1 && source.slice(0, commit) === reference;
}

function sortedBytewise(strings: readonly string[]): string[] {
  return strings
    .map((string) => ({ string, bytes: Buffer.from(string, "utf8") }))
    .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
    .map(({ string }) => string);
}
