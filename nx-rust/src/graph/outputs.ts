import type { TargetConfiguration } from "@nx/devkit";
import { posix } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import type { PickedTriples } from "../cargo/target-triples";
import { namedArtifacts } from "./artifact-names";
import { toPosix } from "./real-path";
import type { InferredTargetName } from "./targets";

/** `path` is relative to the repository when the directory is inside it, and absolute otherwise. */
export type ArtifactDirectory =
  | { inside: true; path: string; shared: boolean }
  | { inside: false; path?: string; shared?: boolean };

// Interpolates targetTriple or falls back to configured triples; unnamed/empty picks yield `{options.targetTriple}` (dropped if unset).
function tripleFolders(triples: PickedTriples): string[] {
  if (triples.kind === "none") return ["{options.targetTriple ?? .}"];
  if (triples.kind === "triples" && triples.triples.length > 0) {
    return triples.triples.map((triple) => `{options.targetTriple ?? ${triple}}`);
  }
  return ["{options.targetTriple}"];
}

// Executor rejects `dev`, `test`, and `bench` on `build`/`doc` because Cargo maps them to `debug`/`release`.
const profileFolder = "{options.profile ?? debug}";

export const uncachedByDesign: Partial<Record<InferredTargetName, string>> = {
  fmt: "it rewrites the crate's files, which a result restored from the cache would not do",
  bench: "benchmark timings differ between runs",
  run: "it runs a binary, whose effects a result restored from the cache would not repeat",
  audit:
    "cargo-audit fetches the advisory database each time it runs, and no input covers it, so a cached pass could hide a newer advisory",
  deny: "cargo-deny fetches the advisory database each time it runs, and no input covers it, so a cached pass could hide a newer advisory",
  update: "it exists to change Cargo.lock",
  lockfile:
    "whether cargo changes Cargo.lock also depends on files outside the repository, such as a [patch] in the Cargo home's configuration, which Nx cannot hash",
  "hakari-check":
    "its verdict depends on the whole package graph, which also follows files outside the repository, such as a [patch] in the Cargo home's configuration, which Nx cannot hash",
  "nx-release-publish":
    "it uploads the crate to a registry, which a result restored from the cache would not do",
  "coverage-baseline":
    "it changes the coverage database and the record of its context in the workspace's target folder, which a result restored from the cache would not do",
};

export interface CachePlace {
  artifacts: ArtifactDirectory;
  tripleProblem?: string;
}

// @mara implements REQ-CACHE-OUTPUTS
export function uncachedReason(
  target: InferredTargetName,
  place: CachePlace,
  namesTriple: boolean,
): string | undefined {
  if (target !== "build" && target !== "doc") return undefined;
  if (!place.artifacts.inside) {
    return "its workspace's artifact directory lies outside the repository, where Nx cannot store files";
  }
  if (target === "doc" && place.artifacts.shared) {
    return "another workspace's artifact directory is the same folder or lies inside it or around it, and restoring one workspace's doc folder from the cache would delete or replace files of the others";
  }
  if (place.tripleProblem !== undefined && !namesTriple) {
    return `${place.tripleProblem}; give the triple as the targetTriple option instead`;
  }
  return undefined;
}

// Returns `[]` rather than omitting `outputs`, because Nx otherwise assigns `{projectRoot}/build` to `build` targets.
// @mara implements ADR-RESULTS-ONLY-CACHE
export function targetOutputs(
  target: InferredTargetName,
  pkg: CargoPackage | undefined,
  artifacts: ArtifactDirectory,
  cached: boolean,
  triples: PickedTriples = { kind: "none" },
): string[] {
  if (!artifacts.inside || !cached) return [];
  const folders = tripleFolders(triples).map(
    (folder) => `{workspaceRoot}/${artifacts.path}/${folder}`,
  );
  if (target === "doc") return folders.map((folder) => `${folder}/doc`);
  if (target !== "build" || pkg === undefined) return [];
  const files = finalFileNames(pkg);
  return folders.flatMap((folder) => files.map((file) => `${folder}/${profileFolder}/${file}`));
}

/**
 * Where `test` keeps the JUnit reports of the crates that nextest tests: `<root>/<folder>/<crate>.xml`.
 * Crate names are unique only within a Cargo workspace, so workspaces that share an artifact
 * directory get a folder each. Nx accepts no output that starts with an option, so `root` is apart.
 */
export function junitPlace(
  artifacts: ArtifactDirectory,
  workspaceRoot: string,
): { root: string; folder: string } | undefined {
  if (artifacts.path === undefined) return undefined;
  // A workspace's folder must not be that of a configuration.
  const folder =
    artifacts.shared === true
      ? toPosix(workspaceRoot).replace(/(?<=^|\/)configurations%*(?=\/|$)/gi, "$&%")
      : ".";
  return {
    root: posix.join(toPosix(artifacts.path), "nx-rust"),
    folder: posix.join("junit", folder),
  };
}

/**
 * Gives each configuration of `test` a report folder of its own, so that its run neither replaces
 * nor restores the report of another. Nx reads the folder from the option in the declared output.
 */
// @mara implements REQ-TEST-REPORTS
export function separateReports(target: TargetConfiguration): TargetConfiguration {
  const folder: unknown = target.options?.junitFolder;
  if (typeof folder !== "string" || target.configurations === undefined) return target;
  const names = Object.keys(target.configurations);
  // The file system may ignore case, as on macOS.
  const differsInCase = (name: string) =>
    names.some((other) => other !== name && other.toLowerCase() === name.toLowerCase());
  return {
    ...target,
    configurations: Object.fromEntries(
      Object.entries(target.configurations).map(([name, options]) => [
        name,
        {
          ...options,
          junitFolder: `${folder}/configurations/${folderName(name, differsInCase(name))}`,
        },
      ]),
    ),
  };
}

// Nx reads some characters of an output as a glob pattern, and a slash would nest folders.
function folderName(configuration: string, encodeCapitals: boolean): string {
  // `.` and `..` name other folders.
  if (/^\.+$/.test(configuration)) return configuration.replace(/\./g, percentEncoded);
  return configuration.replace(encodeCapitals ? /[^a-z\d_.-]/gu : /[^\w.-]/gu, percentEncoded);
}

function percentEncoded(character: string): string {
  return [...Buffer.from(character)]
    .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
    .join("");
}

/** Final artifacts declared by build, including the macOS `.dylib` spelling of a cdylib. */
export function finalFileNames(pkg: CargoPackage): string[] {
  return namedArtifacts(pkg)
    .filter(({ declared }) => declared)
    .flatMap(({ file }) => (file.endsWith(".so") ? [file, `${file.slice(0, -3)}.dylib`] : [file]));
}
