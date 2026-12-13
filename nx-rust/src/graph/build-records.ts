import type { CargoPackage, CargoTarget } from "../cargo/metadata";
import { directoryGroups } from "./artifact-names";
import type { ReportedWorkspace } from "./discovery";
import { wasmTriple } from "./wasm";

/**
 * What the executor of `build` needs to name the dependency files that
 * `cargo build -p <crate>` exports beside the crate's library and binaries,
 * without asking cargo. Graph
 * creation takes it from the `cargo metadata` report and puts it into the
 * metadata of the crate's `build` target, which Nx keeps out of task hashes.
 * Cargo's directories are not part of it: the executor asks cargo for them
 * with the task's environment, which a dotenv file of the task can change.
 */
export interface BuildRecordSource {
  /** The crate's library, if it has one. */
  library?: {
    /** The library's name as Cargo reports it. */
    name: string;
    /** Whether it is a proc macro, which cargo builds for the host whatever the triple. */
    procMacro: boolean;
    /**
     * The library's crate types, its `kind` in the report, such as `cdylib`
     * and `rlib`; absent in a graph made before they were recorded, which
     * names `lib<name>.d` for every triple.
     */
    crateTypes?: string[];
  };
  /** The crate's binaries, with the features that each requires. */
  binaries: { name: string; requiredFeatures: string[] }[];
  /** The crate's features, each with what it turns on, as the report lists them. */
  features: Record<string, string[]>;
  /**
   * The names under which the crate lists its optional dependencies that
   * no platform limits, sorted: a `<dependency>/<feature>` entry for one of
   * them also turns on the crate's feature of the dependency's name.
   */
  optionalDependencies?: string[];
  /**
   * The names of the crate's records that a target of another crate with
   * the same artifact directory shares, such as `cli.d` for two binaries
   * called `cli`. Cargo keeps one record for such a name, that of the crate
   * it built last.
   */
  shared: string[];
  /** Ordinary builds on wasm use these names instead, since a cdylib loses its lib prefix. */
  sharedWasm?: string[];
}

/** The `kind` values of a library target in the `cargo metadata` report. */
const libraryKinds = new Set(["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"]);

export function isWasmTriple(triple: string | undefined): boolean {
  return triple !== undefined && /^wasm(32|64)-/.test(triple);
}

/**
 * The records that cargo exports for a library with these crate types built
 * for `triple`, `undefined` for the host:
 * `lib<name>.d`, and for a `cdylib` built for a wasm triple, whose file is
 * `<name>.wasm` without the `lib` prefix, `<name>.d` in its place, beside
 * `lib<name>.d` where the library has another crate type as well, as cargo
 * 1.100.0 writes them for `wasm32-unknown-unknown`.
 * A graph that recorded no crate types names `lib<name>.d`.
 */
export function libraryRecordNames(
  name: string,
  crateTypes: readonly string[] | undefined,
  triple: string | undefined,
): string[] {
  const stem = name.replace(/-/g, "_");
  const prefixed = `lib${stem}.d`;
  if (!isWasmTriple(triple) || !crateTypes?.includes("cdylib")) {
    return [prefixed];
  }
  return [`${stem}.d`, ...(crateTypes.some((type) => type !== "cdylib") ? [prefixed] : [])];
}

/** The name of the record that cargo exports for a binary: `<name>.d`. */
export function binaryRecordName(name: string): string {
  return `${name}.d`;
}

interface SharedRecords {
  native: string[];
  wasm: string[];
}

/**
 * The record names that targets of more than one crate with the same
 * artifact directory give, for each workspace by its root folder. Workspaces count as
 * having the same artifact directory where `sharers` links them, also
 * through a third, as for the files of `build` (`directoryGroups` in
 * `artifact-names.ts`). Every member of every workspace counts, those
 * without a project too.
 */
// @mara implements REQ-BUILD-INPUT-CHECK
export function sharedRecordNames(
  workspaces: readonly ReportedWorkspace[],
  sharers: ReadonlyMap<ReportedWorkspace, readonly ReportedWorkspace[]>,
): ReadonlyMap<string, SharedRecords> {
  const result = new Map<string, SharedRecords>();
  for (const group of directoryGroups(workspaces, sharers)) {
    const packages = group.flatMap((workspace) => workspace.report.packages);
    const shared = {
      native: sharedNames(packages, undefined),
      wasm: sharedNames(packages, wasmTriple),
    };
    for (const workspace of group) {
      result.set(workspace.root, shared);
    }
  }
  return result;
}

function sharedNames(packages: readonly CargoPackage[], triple: string | undefined): string[] {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const pkg of packages) {
    for (const name of recordNames(pkg, triple)) {
      if (seen.has(name)) {
        shared.add(name);
      }
      seen.add(name);
    }
  }
  return [...shared].sort();
}

/**
 * The {@link BuildRecordSource} of a crate.
 *
 * @param shared The record names that targets of several crates with the
 *   crate's artifact directory give ({@link sharedRecordNames}).
 */
export function buildRecordSource(
  pkg: CargoPackage,
  shared: SharedRecords | undefined,
  target: "build" | "napi-build" | "wasm-build",
): BuildRecordSource {
  const library = pkg.targets.find(isLibrary);
  const native = recordNames(pkg, undefined);
  // wasm-build stages --lib alone, so a binary cannot replace its record.
  const wasm = target === "build" ? recordNames(pkg, wasmTriple) : undefined;
  return {
    ...(library === undefined
      ? {}
      : {
          library: {
            name: library.name,
            procMacro: library.kind.includes("proc-macro"),
            crateTypes: [...library.kind],
          },
        }),
    binaries: pkg.targets
      .filter((target) => target.kind.includes("bin"))
      .map((target) => ({
        name: target.name,
        requiredFeatures: [...(target["required-features"] ?? [])],
      })),
    features: Object.fromEntries(
      Object.entries(pkg.features ?? {}).map(([name, enables]) => [name, [...enables]]),
    ),
    optionalDependencies: [
      ...new Set(
        pkg.dependencies
          .filter((dependency) => dependency.optional === true && !dependency.target)
          .map((dependency) => dependency.rename ?? dependency.name),
      ),
    ].sort(),
    shared: shared?.native.filter((name) => native.has(name)) ?? [],
    ...(wasm === undefined
      ? {}
      : { sharedWasm: shared?.wasm.filter((name) => wasm.has(name)) ?? [] }),
  };
}

// Count a name only once per crate, even if its own binary and cdylib share it.
function recordNames(pkg: CargoPackage, triple: string | undefined): Set<string> {
  return new Set(
    pkg.targets.flatMap((target) =>
      isLibrary(target)
        ? libraryRecordNames(target.name, target.kind, triple)
        : target.kind.includes("bin")
          ? [binaryRecordName(target.name)]
          : [],
    ),
  );
}

function isLibrary(target: CargoTarget): boolean {
  return target.kind.some((kind) => libraryKinds.has(kind));
}
