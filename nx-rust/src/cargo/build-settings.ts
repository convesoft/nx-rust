import { existsSync, readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { errorCode, isRecord } from "../common";
import { configFiles, includedPaths } from "./redirections";

export interface BuildSetting {
  file: string;
  value: unknown;
  /** True when Cargo reads the file only via `include` (ignored by Cargo 1.91). */
  included: boolean;
}

export interface UnreadableFile {
  file: string;
  unreadable: true;
  included: boolean;
}

/** Values of `build.<key>` in Cargo's config walk, in descending precedence. */
export function buildSettings(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): BuildSetting[] {
  return tableSettings(folder, env, "build", key);
}

/** Values of `<table>.<key>` in Cargo's config walk, in descending precedence. */
export function tableSettings(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
  table: string,
  key: string,
): BuildSetting[] {
  return buildSettingsAndUnreadable(folder, env, key, table).filter(
    (entry): entry is BuildSetting => !("unreadable" in entry),
  );
}

/** Like `tableSettings`, preserving unreadable config files in precedence order. */
export function buildSettingsAndUnreadable(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  table = "build",
): (BuildSetting | UnreadableFile)[] {
  const entries: (BuildSetting | UnreadableFile)[] = [];
  const walked = new Set<string>();
  for (const [legacy, current] of configFiles(folder, env)) {
    const file = existsSync(legacy) ? legacy : current;
    if (!walked.has(file)) {
      walked.add(file);
      // Fresh visited set per walk entry so a file also included deeper still counts where Cargo 1.91 reads it.
      collect(file, table, key, false, new Set(), entries);
    }
  }
  return entries;
}

// Descending precedence: file's own value, then includes from last to first.
function collect(
  file: string,
  tableName: string,
  key: string,
  included: boolean,
  read: Set<string>,
  entries: (BuildSetting | UnreadableFile)[],
): void {
  if (read.has(file)) {
    return;
  }
  read.add(file);
  let table: Record<string, unknown>;
  try {
    table = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      entries.push({ file, unreadable: true, included });
    }
    return;
  }
  const settings = table[tableName];
  if (isRecord(settings) && settings[key] !== undefined) {
    entries.push({ file, value: settings[key], included });
  }
  for (const next of includedPaths(table, file).reverse()) {
    collect(next, tableName, key, true, read, entries);
  }
}
