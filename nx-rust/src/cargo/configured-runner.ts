import { existsSync, readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { isRecord, messageOf } from "../common";
import { configFiles, includedPaths } from "./redirections";

export interface ConfiguredRunner {
  source: string;
  detail: string;
}

export function runnerVariable(triple: string): string {
  return `CARGO_TARGET_${triple.toUpperCase().replace(/[-.]/g, "_")}_RUNNER`;
}

/**
 * Conservatively detects any env var, config file (both legacy and `.toml`, plus includes),
 * or unreadable config file that may configure a host runner on Cargo 1.91 or 1.100.
 */
// @mara implements REQ-TEST-RUNNER
export function configuredRunner(
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  host: string,
): ConfiguredRunner | undefined {
  const variable = runnerVariable(host);
  if (env[variable] !== undefined) {
    return { source: variable, detail: "is set" };
  }
  const read = new Set<string>();
  for (const pair of configFiles(workspaceRoot, env)) {
    for (const file of pair) {
      const found = fileRunner(file, host, read);
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
}

function fileRunner(file: string, host: string, read: Set<string>): ConfiguredRunner | undefined {
  if (read.has(file) || !existsSync(file)) {
    return undefined;
  }
  read.add(file);
  let table: Record<string, unknown>;
  try {
    table = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    return {
      source: file,
      detail: `cannot be read or parsed (${messageOf(error).split("\n")[0]}), so it may set one`,
    };
  }
  if (isRecord(table.target)) {
    for (const [key, value] of Object.entries(table.target)) {
      if (
        (key === host || key.startsWith("cfg(")) &&
        isRecord(value) &&
        value.runner !== undefined
      ) {
        return { source: file, detail: `sets runner under [target.${quotedKey(key)}]` };
      }
    }
  }
  for (const next of includedPaths(table, file)) {
    const found = fileRunner(next, host, read);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function quotedKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : `'${key}'`;
}
