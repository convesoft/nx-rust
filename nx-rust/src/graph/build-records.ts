import type { CargoPackage, CargoTarget } from "../cargo/metadata";
import { isBinaryTarget, targetStem } from "./artifact-kinds";
import { directoryGroups } from "./artifact-names";
import type { ReportedWorkspace } from "./discovery";
import { wasmTriple } from "./wasm";

/** Stored in `build` target metadata (out of hashes) so the executor can name Cargo `.d` dep-info files. */
export interface BuildRecordSource {
  library?: {
    name: string;
    procMacro: boolean;
    /** Absent in graphs recorded before crateTypes were added (falls back to `lib<name>.d`). */
    crateTypes?: string[];
  };
  binaries: { name: string; requiredFeatures: string[] }[];
  features: Record<string, string[]>;
  /** Unconditional optional dependency names, sorted; `<dep>/<feat>` also enables `<dep>`. */
  optionalDependencies?: string[];
  shared: string[];
  /** Ordinary builds on wasm use these names instead, since a cdylib loses its `lib` prefix. */
  sharedWasm?: string[];
}

const libraryKinds = new Set(["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"]);

export function isWasmTriple(triple: string | undefined): boolean {
  return triple !== undefined && /^wasm(32|64)-/.test(triple);
}

// On wasm, a cdylib emits `<stem>.d` (without `lib`), plus `lib<stem>.d` if it has another crate type.
export function libraryRecordNames(
  name: string,
  crateTypes: readonly string[] | undefined,
  triple: string | undefined,
): string[] {
  const stem = targetStem(name);
  const prefixed = `lib${stem}.d`;
  if (!isWasmTriple(triple) || !crateTypes?.includes("cdylib")) return [prefixed];
  return [`${stem}.d`, ...(crateTypes.some((type) => type !== "cdylib") ? [prefixed] : [])];
}

export function binaryRecordName(name: string): string {
  return `${name}.d`;
}

interface SharedRecords {
  native: string[];
  wasm: string[];
}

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
    for (const workspace of group) result.set(workspace.root, shared);
  }
  return result;
}

function sharedNames(packages: readonly CargoPackage[], triple: string | undefined): string[] {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const pkg of packages) {
    for (const name of recordNames(pkg, triple)) {
      if (seen.has(name)) shared.add(name);
      seen.add(name);
    }
  }
  return [...shared].sort();
}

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
    binaries: pkg.targets.filter(isBinaryTarget).map((t) => ({
      name: t.name,
      requiredFeatures: [...(t["required-features"] ?? [])],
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
        : isBinaryTarget(target)
          ? [binaryRecordName(target.name)]
          : [],
    ),
  );
}

function isLibrary(target: CargoTarget): boolean {
  return target.kind.some((kind) => libraryKinds.has(kind));
}
