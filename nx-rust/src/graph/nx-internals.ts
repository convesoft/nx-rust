import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../common";
import {
  loadDevkitInternals,
  loadRetrieveWorkspaceFiles,
  NxBridgeError,
  type NxDevkitInternals,
} from "../compatibility/nx-bridge";

export interface NxGraphInternals {
  mergeTargetConfigurations: NxDevkitInternals["mergeTargetConfigurations"];
  findMatchingConfigFiles: NxDevkitInternals["findMatchingConfigFiles"];
  pluginFiles(
    workspaceRoot: string,
    pattern: string,
    include: readonly string[] | undefined,
    exclude: readonly string[] | undefined,
  ): Promise<string[]>;
}

const pluginFilesPath = "nx/src/project-graph/utils/retrieve-workspace-files";
const pluginFilesPart = "retrieveProjectConfigurationPaths";
const loaded = new Map<string, NxGraphInternals>();

export function withNxBridge<T>(load: () => T, onUnsupported: (error: NxBridgeError) => Error): T {
  try {
    return load();
  } catch (error) {
    if (error instanceof NxBridgeError) throw onUnsupported(error);
    throw error;
  }
}

// Private Nx internals can change between majors (RISK-UPSTREAM-CHANGES); verify
// each export and return shape so breakage fails loudly rather than skewing the graph.
export function nxGraphInternals(workspaceRoot: string): NxGraphInternals {
  const cached = loaded.get(workspaceRoot);
  if (cached !== undefined) return cached;
  const nx = withNxBridge(
    () =>
      loadDevkitInternals(workspaceRoot, ["mergeTargetConfigurations", "findMatchingConfigFiles"]),
    (error) => unsupported(error.message),
  );
  const internals: NxGraphInternals = {
    mergeTargetConfigurations: (...args) =>
      checked(
        nx.mergeTargetConfigurations(...args),
        "mergeTargetConfigurations",
        "no target configuration",
        isRecord,
      ),
    findMatchingConfigFiles: (...args) =>
      checked(
        nx.findMatchingConfigFiles(...args),
        "findMatchingConfigFiles",
        "no list of file paths",
        isPathList,
      ),
    pluginFiles: async (root, pattern, include, exclude) => {
      const { retrieveProjectConfigurationPaths: retrieve } = withNxBridge(
        () => loadRetrieveWorkspaceFiles(workspaceRoot, [pluginFilesPart]),
        (error) => unsupported(error.message),
      );
      return checked(
        (await retrieve(root, [{ createNodes: [pattern], include, exclude }])) as string[],
        pluginFilesPart,
        "no list of file paths",
        isPathList,
        pluginFilesPath,
      );
    },
  };
  loaded.set(workspaceRoot, internals);
  return internals;
}

// Non-fatal directory-ignore check via Nx's `createGitIgnoreChecker`; returns `undefined` if unavailable.
export function nxIgnoreRules(workspaceRoot: string): ((directory: string) => boolean) | undefined {
  let create: NxDevkitInternals["createGitIgnoreChecker"];
  try {
    create = loadDevkitInternals(workspaceRoot, ["createGitIgnoreChecker"]).createGitIgnoreChecker;
  } catch {
    return undefined;
  }
  const checker = create({
    read(path: string): string | null {
      try {
        return readFileSync(join(workspaceRoot, path), "utf8");
      } catch {
        return null;
      }
    },
  }) as { isIgnoredDirectory?: unknown } | null | undefined;
  const isIgnoredDirectory = checker?.isIgnoredDirectory;
  return typeof isIgnoredDirectory === "function"
    ? (directory) => isIgnoredDirectory.call(checker, directory) !== false
    : undefined;
}

function checked<T>(
  result: T,
  part: string,
  lacking: string,
  isExpected: (value: unknown) => boolean,
  path = "nx/src/devkit-internals",
): T {
  if (!isExpected(result)) throw unsupported(`the result of ${part} from ${path} is ${lacking}`);
  return result;
}

const isPathList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((path) => typeof path === "string");

function unsupported(detail: string): Error {
  return new Error(
    [
      `nx-rust cannot create the project graph with the installed Nx: ${detail}.`,
      "It reads the settings of the nx metadata tables in Cargo.toml and of its entries in nx.json through parts of Nx that are not public API, and the installed Nx does not have them in the form it expects.",
      "Use an Nx version that @convesoft/nx-rust supports, or a version of @convesoft/nx-rust that supports the installed Nx.",
    ].join("\n"),
  );
}
