import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import { errorCode, isRecord, messageOf } from "../common";

export interface Redirection {
  table: "patch" | "replace" | "paths";
  folder: string;
  file: string;
  key?: string;
}

export interface ConfigFile {
  file: string;
  keys: string[];
}

export interface WorkspaceRedirections {
  redirections: Redirection[];
  includedFiles: string[];
  configFiles: ConfigFile[];
  warnings: string[];
}

/**
 * Reads `[patch]`, `[replace]`, and `paths` redirections from the root manifest
 * and Cargo config files (following `include`, with warnings on unreadable includes
 * because Cargo 1.91 ignores `include`).
 */
// @mara implements REQ-DEPENDENCY-EDGES
export async function readRedirections(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkspaceRedirections> {
  const manifest = join(workspaceRoot, "Cargo.toml");
  const found: WorkspaceRedirections = {
    redirections: [],
    includedFiles: [],
    configFiles: [],
    warnings: [],
  };
  const table = await readToml(manifest);
  if (table !== undefined) {
    found.redirections.push(...patchEntries(table.patch, dirname(manifest), manifest));
    for (const [key, entry] of Object.entries(asTable(table.replace))) {
      const path = asTable(entry).path;
      if (typeof path === "string") {
        found.redirections.push({
          table: "replace",
          folder: resolve(workspaceRoot, path),
          file: manifest,
          key,
        });
      }
    }
  }
  const read = new Set<string>();
  for (const [legacy, current] of configFiles(workspaceRoot, env)) {
    await readConfig(existsSync(legacy) ? legacy : current, read, found);
  }
  return found;
}

export function cargoHome(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return env.CARGO_HOME ? resolve(folder, env.CARGO_HOME) : join(env.HOME || homedir(), ".cargo");
}

/** `[legacy, current]` config file pairs in descending precedence from `folder` up, plus Cargo home. */
export function configFiles(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
): [string, string][] {
  const files: [string, string][] = [];
  let current = resolve(folder);
  for (;;) {
    files.push([join(current, ".cargo", "config"), join(current, ".cargo", "config.toml")]);
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  const home = cargoHome(folder, env);
  files.push([join(home, "config"), join(home, "config.toml")]);
  return files;
}

/** Resolved paths referenced by `table.include` relative to `file`'s directory, in written order. */
export function includedPaths(table: Record<string, unknown>, file: string): string[] {
  const includes = Array.isArray(table.include) ? table.include : [table.include];
  const base = dirname(file);
  const paths: string[] = [];
  for (const include of includes) {
    const path = typeof include === "string" ? include : asTable(include).path;
    if (typeof path === "string") {
      paths.push(resolve(base, path));
    }
  }
  return paths;
}

async function readConfig(
  file: string,
  read: Set<string>,
  found: WorkspaceRedirections,
  includedFrom?: string,
): Promise<void> {
  if (read.has(file)) {
    return;
  }
  read.add(file);
  let table: Record<string, unknown> | undefined;
  try {
    table = await readToml(file);
  } catch (error) {
    if (includedFrom === undefined) {
      throw error;
    }
    const reason = error instanceof TomlError ? error.reason : String(error);
    found.warnings.push(
      [
        `nx-rust: ${file}, which ${includedFrom} includes, cannot be read: ${reason}`,
        "nx-rust skips it, so a [patch] or paths entry in it gives no edges. Cargo 1.91 ignores include, and later versions fail on such a file.",
        `Correct the file's TOML, or remove it from include in ${includedFrom}.`,
      ].join("\n"),
    );
    return;
  }
  if (table === undefined) {
    return;
  }
  if (includedFrom !== undefined) {
    found.includedFiles.push(file);
  }
  found.configFiles.push({ file, keys: Object.keys(table) });
  // Cargo resolves config paths relative to the parent of the directory holding the config file.
  const base = dirname(dirname(file));
  found.redirections.push(...patchEntries(table.patch, base, file));
  if (Array.isArray(table.paths)) {
    for (const path of table.paths) {
      if (typeof path === "string") {
        found.redirections.push({ table: "paths", folder: resolve(base, path), file });
      }
    }
  }
  for (const next of includedPaths(table, file)) {
    await readConfig(next, read, found, file);
  }
}

function patchEntries(patch: unknown, base: string, file: string): Redirection[] {
  const redirections: Redirection[] = [];
  for (const [key, source] of Object.entries(asTable(patch))) {
    for (const entry of Object.values(asTable(source))) {
      const path = asTable(entry).path;
      if (typeof path === "string") {
        redirections.push({ table: "patch", folder: resolve(base, path), file, key });
      }
    }
  }
  return redirections;
}

class TomlError extends Error {
  constructor(
    file: string,
    readonly reason: string,
  ) {
    super(
      [
        `nx-rust could not parse ${file}: ${reason}`,
        "nx-rust reads this file for the [patch], [replace] and paths entries that cargo applies, because a crate that cargo may build in place of a dependency needs an edge in the graph.",
        "If cargo accepts the file, please report this at https://github.com/convesoft/nx-rust/issues.",
      ].join("\n"),
    );
    this.name = "TomlError";
  }
}

async function readToml(file: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      return undefined;
    }
    throw error;
  }
  try {
    return parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new TomlError(file, messageOf(error));
  }
}

function asTable(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
