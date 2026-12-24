import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pushMap } from "../common";
import { buildSettingsAndUnreadable } from "../cargo/build-settings";
import { hostTriple } from "../cargo/host-triple";
import { runMetadataSync } from "../cargo/metadata";
import { pickedTriples } from "../cargo/target-triples";
import { shellQuote } from "../graph/artifact-kinds";
import { realPath } from "../graph/real-path";

export const wrapperFile = join("target", "affected", "nx-rust-rustc-wrapper.sh");
/** Cargo does not track the wrapper, so both kinds of artifacts need a folder of their own. */
export const localBuildFolder = join("target", "affected", "build-local");

/** The part of `cargo metadata` with dependencies that this file reads. */
export interface ResolvedMetadata {
  packages: { id: string; source: string | null; manifest_path: string }[];
  resolve: { nodes: { id: string; dependencies: string[] }[] };
}

/**
 * Folders of the crates that can do without instrumentation: registry and git sources, whose
 * changes show in `Cargo.lock`. A crate that reaches a local one, as through `[patch]`, compiles
 * that crate's generic, inline and macro code itself, so it stays instrumented. Vendored sources
 * lie in the repository, so they count as local.
 */
export function uninstrumentedFolders(metadata: ResolvedMetadata): string[] {
  const dependents = new Map<string, string[]>();
  for (const node of metadata.resolve.nodes) {
    for (const dependency of node.dependencies) {
      pushMap(dependents, dependency, node.id);
    }
  }
  const instrumented = new Set(
    metadata.packages
      .filter(
        (pkg) =>
          pkg.source === null ||
          existsSync(join(dirname(pkg.manifest_path), ".cargo-checksum.json")),
      )
      .map((pkg) => pkg.id),
  );
  for (const id of instrumented) {
    for (const dependent of dependents.get(id) ?? []) instrumented.add(dependent);
  }
  return metadata.packages
    .filter((pkg) => !instrumented.has(pkg.id))
    .map((pkg) => dirname(pkg.manifest_path))
    .sort();
}

/**
 * Asks cargo for the dependencies of the build and more: every feature of the members, and the
 * collection's own, which can name a feature of a dependency.
 */
export function resolvedMetadata(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  options: { locked: boolean; features?: readonly string[] },
): ResolvedMetadata {
  const host = hostTriple(workspaceRoot, env);
  // Another triple also builds build scripts for the host, so only a host build is filtered.
  const filtered = host !== undefined && pickedTriples(workspaceRoot, env, host).kind === "none";
  const { report } = runMetadataSync(
    [
      "metadata",
      "--format-version",
      "1",
      "--all-features",
      ...(options.features?.length ? ["--features", options.features.join(",")] : []),
      ...(filtered ? ["--filter-platform", host] : []),
      ...(options.locked ? ["--locked"] : []),
    ],
    workspaceRoot,
    env,
    (message, stderr) => new Error([message, stderr.trim()].filter(Boolean).join(": ")),
  );
  const metadata = report as unknown as Partial<ResolvedMetadata>;
  if (!Array.isArray(metadata.packages) || !Array.isArray(metadata.resolve?.nodes)) {
    throw new Error("cargo metadata printed no packages or resolved dependencies");
  }
  return metadata as ResolvedMetadata;
}

/** The `rustc` wrapper that Cargo would run, which the plugin's wrapper has to keep running. */
export function configuredWrapper(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): { wrapper: string } | { problem: string } {
  const named = env.RUSTC_WRAPPER ?? env.CARGO_BUILD_RUSTC_WRAPPER;
  if (named !== undefined) {
    return { wrapper: named.includes("/") ? resolve(realPath(workspaceRoot), named) : named };
  }
  const settings = buildSettingsAndUnreadable(workspaceRoot, env, "rustc-wrapper");
  const unreadable = settings.find((entry) => "unreadable" in entry);
  if (unreadable !== undefined) {
    return { problem: `the Cargo configuration ${unreadable.file} cannot be read` };
  }
  const [applied, direct] = [settings[0], settings.find((entry) => !entry.included)].map(
    (entry) => {
      if (entry === undefined || !("value" in entry) || typeof entry.value !== "string") return "";
      return entry.value.includes("/")
        ? resolve(dirname(dirname(entry.file)), entry.value)
        : entry.value;
    },
  );
  // Cargo 1.91 ignores `include`, and later versions apply it.
  return applied === direct
    ? { wrapper: applied }
    : {
        problem: `Cargo versions differ in whether they apply the build.rustc-wrapper of ${settings[0].file}, which an include reads`,
      };
}

function wrapperScript(wrapper: string): string {
  return [
    "#!/bin/sh",
    "# Written by @convesoft/nx-rust for coverage-baseline with skipDependencyCoverage.",
    '# "$0.crates" lists the folders of the crates to build without instrumentation.',
    'if [ -n "$CARGO_MANIFEST_DIR" ] && grep -Fxq -e "$CARGO_MANIFEST_DIR" "$0.crates"; then',
    "  left=$#",
    '  while [ "$left" -gt 0 ]; do',
    "    argument=$1",
    "    shift",
    "    left=$((left - 1))",
    '    if [ "$argument" = -Cinstrument-coverage ]; then',
    "      continue",
    "    fi",
    '    if [ "$argument" = -C ] && [ "$left" -gt 0 ] && [ "$1" = instrument-coverage ]; then',
    "      shift",
    "      left=$((left - 1))",
    "      continue",
    "    fi",
    '    set -- "$@" "$argument"',
    "  done",
    "fi",
    `exec ${wrapper === "" ? "" : `${shellQuote(wrapper)} `}"$@"`,
    "",
  ].join("\n");
}

/** Writes the wrapper and returns the variables of the collection that uses it. */
export function localCoverageVariables(
  workspaceRoot: string,
  wrapper: string,
  folders: readonly string[],
): Record<string, string> {
  const file = join(workspaceRoot, wrapperFile);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.crates`, folders.map((folder) => `${folder}\n`).join(""));
  writeFileSync(file, wrapperScript(wrapper));
  chmodSync(file, 0o755);
  return {
    RUSTC_WRAPPER: file,
    CARGO_BUILD_BUILD_DIR: join(workspaceRoot, localBuildFolder),
  };
}
