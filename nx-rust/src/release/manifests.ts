import { parse } from "smol-toml";
import { isRecord } from "../common";

export type TomlTable = Record<string, unknown>;

export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseError";
  }
}

export function parseManifest(text: string, manifest: string): TomlTable {
  try {
    return parse(text) as TomlTable;
  } catch (error) {
    throw new ReleaseError(
      `${manifest} is no valid TOML, so nx release version cannot read it: ${(error as Error).message.split("\n")[0]}. Correct the manifest and run the command again.`,
    );
  }
}

export type CrateVersion =
  | { kind: "own"; version: string }
  | { kind: "inherited" }
  | { kind: "missing" };

export function crateVersion(manifest: TomlTable): CrateVersion {
  const version = isRecord(manifest.package) ? manifest.package.version : undefined;
  if (typeof version === "string") {
    return { kind: "own", version };
  }
  if (isRecord(version) && version.workspace === true) {
    return { kind: "inherited" };
  }
  return { kind: "missing" };
}

export function workspaceVersion(root: TomlTable): string | undefined {
  const workspace = isRecord(root.workspace) ? root.workspace : undefined;
  const version = isRecord(workspace?.package) ? workspace.package.version : undefined;
  return typeof version === "string" ? version : undefined;
}

export const packageVersionPath = ["package", "version"] as const;
export const workspaceVersionPath = ["workspace", "package", "version"] as const;

export interface DependencyEntry {
  path: string[];
  kind: "normal" | "dev" | "build" | "workspace";
  target: string | null;
  key: string;
  entry: TomlTable;
}

const dependencyTables = [
  ["dependencies", "normal"],
  ["dev-dependencies", "dev"],
  ["dev_dependencies", "dev"],
  ["build-dependencies", "build"],
  ["build_dependencies", "build"],
] as const;

export function dependencyEntries(manifest: TomlTable): DependencyEntry[] {
  const entries: DependencyEntry[] = [];
  const add = (
    path: string[],
    table: unknown,
    kind: DependencyEntry["kind"],
    target: string | null,
  ) => {
    if (!isRecord(table)) {
      return;
    }
    for (const [key, value] of Object.entries(table)) {
      const entry = typeof value === "string" ? { version: value } : isRecord(value) ? value : {};
      entries.push({ path: [...path, key], kind, target, key, entry });
    }
  };
  for (const [name, kind] of dependencyTables) {
    add([name], manifest[name], kind, null);
  }
  if (isRecord(manifest.target)) {
    for (const [platform, table] of Object.entries(manifest.target)) {
      if (isRecord(table)) {
        for (const [name, kind] of dependencyTables) {
          add(["target", platform, name], table[name], kind, platform);
        }
      }
    }
  }
  if (isRecord(manifest.workspace)) {
    add(["workspace", "dependencies"], manifest.workspace.dependencies, "workspace", null);
  }
  return entries;
}

export function tableName(entry: { path: readonly string[] }): string {
  return entry.path
    .slice(0, -1)
    .map((key) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : `'${key}'`))
    .join(".");
}

export interface PatchEntry {
  path: string[];
  source: string;
  key: string;
  entry: TomlTable;
}

export function patchEntries(document: TomlTable): PatchEntry[] {
  const entries: PatchEntry[] = [];
  if (isRecord(document.patch)) {
    for (const [source, table] of Object.entries(document.patch)) {
      if (isRecord(table)) {
        for (const [key, entry] of Object.entries(table)) {
          if (isRecord(entry)) {
            entries.push({ path: ["patch", source, key], source, key, entry });
          }
        }
      }
    }
  }
  return entries;
}

export interface ReplaceEntry {
  spec: string;
  entry: TomlTable;
}

export function replaceEntries(manifest: TomlTable): ReplaceEntry[] {
  return isRecord(manifest.replace)
    ? Object.entries(manifest.replace)
        .filter((entry): entry is [string, TomlTable] => isRecord(entry[1]))
        .map(([spec, entry]) => ({ spec, entry }))
    : [];
}

export interface ProfileSpec {
  profile: string;
  spec: string;
}

export function profileSpecs(document: TomlTable): ProfileSpec[] {
  const specs: ProfileSpec[] = [];
  if (isRecord(document.profile)) {
    for (const [profile, table] of Object.entries(document.profile)) {
      if (isRecord(table) && isRecord(table.package)) {
        for (const spec of Object.keys(table.package)) {
          specs.push({ profile, spec });
        }
      }
    }
  }
  return specs;
}

// Parses package ID specs like `base`, `base@0.1`, `<url>#base@0.1.0`, or `<url>#0.1.0`.
export function parsePackageSpec(
  spec: string,
): { url?: string; name: string; version?: string } | undefined {
  const hash = spec.indexOf("#");
  const url = hash === -1 ? undefined : spec.slice(0, hash);
  const rest = hash === -1 ? spec : spec.slice(hash + 1);
  const match =
    /^([A-Za-z0-9_-]+)?(?:[@:]([0-9][^@:]*))?$/.exec(rest) ?? /^()([0-9][^@:]*)$/.exec(rest);
  if (match === null) {
    return undefined;
  }
  const name =
    match[1] || (url === undefined ? "" : (url.replace(/\/+$/, "").split("/").pop() ?? ""));
  return name === "" ? undefined : { url, name, version: match[2] || undefined };
}
