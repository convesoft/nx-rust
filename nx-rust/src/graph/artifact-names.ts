import { dirname, relative } from "node:path";
import type { CargoPackage } from "../cargo/metadata";
import { compareText, formatList, pushMap } from "../common";
import { isBinaryTarget, targetStem } from "./artifact-kinds";
import type { ReportedWorkspace } from "./discovery";
import { leavesFolder, realPath } from "./real-path";
import { testReplacesExecutables } from "./targets";

export interface SharedArtifactNames {
  build: ReadonlyMap<string, string>;
  test: ReadonlyMap<string, string>;
  libraries: ReadonlyMap<string, string>;
  warnings: readonly { message: string; manifests: readonly string[] }[];
}

export interface NamedArtifact {
  /** File name using the Linux `.so` spelling for native dynamic libraries. */
  file: string;
  kind: "binary" | "library";
  declared: boolean;
}

interface Writer extends NamedArtifact {
  pkg: CargoPackage;
  workspace: ReportedWorkspace;
}

// Final files a build can write (macOS `.dylib` collides iff `.so` does; dylib/proc-macro are uplifted but undeclared).
export function namedArtifacts(pkg: CargoPackage): NamedArtifact[] {
  return pkg.targets.flatMap((target): NamedArtifact[] => {
    if (isBinaryTarget(target)) {
      return [
        { file: target.name, kind: "binary", declared: true },
        { file: `${target.name}.wasm`, kind: "binary", declared: true },
      ];
    }
    const stem = targetStem(target.name);
    const library = `lib${stem}`;
    const artifacts: NamedArtifact[] = [];
    if (["cdylib", "dylib", "proc-macro"].some((kind) => target.kind.includes(kind))) {
      artifacts.push({
        file: `${library}.so`,
        kind: "library",
        declared: target.kind.includes("cdylib"),
      });
    }
    if (target.kind.includes("cdylib")) {
      artifacts.push({ file: `${stem}.wasm`, kind: "library", declared: true });
    }
    if (target.kind.includes("staticlib")) {
      artifacts.push({ file: `${library}.a`, kind: "library", declared: true });
    }
    return artifacts;
  });
}

/** Host tests and benches cannot replace a wasm artifact. */
export function isWasmArtifact(file: string): boolean {
  return file.endsWith(".wasm");
}

// Case- and NFD-folded for macOS-safe collision detection on every host; upper->lower aligns `ß` and `ss`.
export function foldedFileName(name: string): string {
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
}

// Detects cross-crate output filename collisions within each connected group of shared artifact directories.
// Two targets of one crate do not collide; colliding builds (and affected `test` targets) run uncached.
// @mara implements REQ-CACHE-OUTPUTS
export function sharedArtifactNames(
  workspaces: readonly ReportedWorkspace[],
  sharers: ReadonlyMap<ReportedWorkspace, readonly ReportedWorkspace[]>,
  directoryOf: (workspace: ReportedWorkspace) => string,
  repositoryRoot: string,
): SharedArtifactNames {
  const build = new Map<string, string[]>();
  const test = new Map<string, string[]>();
  const libraries = new Map<string, string[]>();
  const warnings: { message: string; manifests: string[] }[] = [];
  const folderOf = (pkg: CargoPackage) =>
    repositoryFolder(dirname(pkg.manifest_path), repositoryRoot);
  for (const group of directoryGroups(workspaces, sharers)) {
    const byName = new Map<string, Writer[]>();
    for (const workspace of group) {
      for (const pkg of workspace.report.packages) {
        for (const artifact of namedArtifacts(pkg)) {
          pushMap(byName, foldedFileName(artifact.file), { ...artifact, pkg, workspace });
        }
      }
    }
    for (const [, writers] of [...byName].sort(([a], [b]) => compareText(a, b))) {
      const crates = uniqueCrates(writers).sort((a, b) => compareText(folderOf(a), folderOf(b)));
      if (crates.length < 2) continue;
      // Two binaries or two cdylibs already collide under their native names.
      const kind = isWasmArtifact(writers[0].file) ? "wasm" : writers[0].kind;
      if (kind === "wasm" && writers.every((writer) => writer.kind === writers[0].kind)) continue;
      const label = crateLabels(crates, folderOf);
      const builds = crates.filter((pkg) =>
        writers.some((writer) => writer.pkg === pkg && writer.declared),
      );
      const tests = kind === "binary" ? builds.filter(testReplacesExecutables) : [];
      // wasm-build compiles with --lib in its own stage, without the binary.
      if (kind === "library") {
        for (const pkg of crates) {
          pushMap(libraries, pkg.manifest_path, sharedClause(pkg, writers, crates, folderOf));
        }
      }
      for (const pkg of builds) {
        const clause = sharedClause(pkg, writers, crates, folderOf);
        pushMap(build, pkg.manifest_path, clause);
        if (tests.includes(pkg)) pushMap(test, pkg.manifest_path, clause);
      }
      warnings.push({
        message: sharedNameWarning({
          crates: crates.map((pkg) => `${pkg.name} in ${folderOf(pkg)}`),
          files: [...new Set(writers.map((writer) => writer.file))].sort(compareText),
          kind,
          directories: [
            ...new Set(
              group
                .filter((workspace) => writers.some((writer) => writer.workspace === workspace))
                .map(directoryOf),
            ),
          ].sort(compareText),
          builds: builds.map(label),
          tests: tests.map(label),
          workspaces: new Set(
            writers
              .filter((writer) => crates.includes(writer.pkg))
              .map((writer) => writer.workspace),
          ).size,
        }),
        manifests: crates.map((pkg) => pkg.manifest_path),
      });
    }
  }
  return {
    build: new Map(
      [...build].map(([manifest, clauses]) => [
        manifest,
        `files that its build writes can lie at the paths of files that other crates write, in the same artifact directory or in one inside the other, where cargo keeps the file that it wrote last, so that a stored result could hold another crate's file: ${clauses.join("; ")}`,
      ]),
    ),
    test: new Map(
      [...test].map(([manifest, clauses]) => [
        manifest,
        `its integration tests or benches run its executables as CARGO_BIN_EXE_<name>, which can lie at the paths of files that other crates write, in the same artifact directory or in one inside the other, so that the tests could run another crate's executable: ${clauses.join("; ")}`,
      ]),
    ),
    libraries: new Map([...libraries].map(([manifest, clauses]) => [manifest, clauses.join("; ")])),
    warnings,
  };
}

/** Connected components of workspaces that share an artifact directory through `sharers`. */
export function directoryGroups(
  workspaces: readonly ReportedWorkspace[],
  sharers: ReadonlyMap<ReportedWorkspace, readonly ReportedWorkspace[]>,
): ReportedWorkspace[][] {
  const seen = new Set<ReportedWorkspace>();
  const groups: ReportedWorkspace[][] = [];
  for (const workspace of workspaces) {
    if (seen.has(workspace)) continue;
    seen.add(workspace);
    const group: ReportedWorkspace[] = [];
    const queue = [workspace];
    while (queue.length > 0) {
      const next = queue.shift() as ReportedWorkspace;
      group.push(next);
      for (const other of sharers.get(next) ?? []) {
        if (!seen.has(other)) {
          seen.add(other);
          queue.push(other);
        }
      }
    }
    groups.push(group);
  }
  return groups;
}

function uniqueCrates(writers: readonly Writer[]): CargoPackage[] {
  const crates = new Map<string, CargoPackage>();
  for (const { pkg } of writers) {
    if (!crates.has(pkg.manifest_path)) crates.set(pkg.manifest_path, pkg);
  }
  return [...crates.values()];
}

function crateLabels(
  crates: readonly CargoPackage[],
  folderOf: (pkg: CargoPackage) => string,
): (pkg: CargoPackage) => string {
  const counts = new Map<string, number>();
  for (const pkg of crates) counts.set(pkg.name, (counts.get(pkg.name) ?? 0) + 1);
  return (pkg) => ((counts.get(pkg.name) ?? 0) > 1 ? `${pkg.name} in ${folderOf(pkg)}` : pkg.name);
}

function sharedClause(
  pkg: CargoPackage,
  writers: readonly Writer[],
  crates: readonly CargoPackage[],
  folderOf: (pkg: CargoPackage) => string,
): string {
  const own = [
    ...new Set(writers.filter((writer) => writer.pkg === pkg).map((writer) => writer.file)),
  ];
  const others = crates.filter((other) => other !== pkg);
  return `${formatList(own)}, which ${formatList(others.map((other) => `${other.name} in ${folderOf(other)}`))} ${others.length > 1 ? "write" : "writes"} too`;
}

// @mara implements REQ-DIAGNOSTICS
function sharedNameWarning(shared: {
  crates: string[];
  files: string[];
  kind: "binary" | "library" | "wasm";
  directories: string[];
  builds: string[];
  tests: string[];
  workspaces: number;
}): string {
  const { crates, files, kind, directories, builds, tests, workspaces } = shared;
  const what =
    kind === "wasm"
      ? `a binary and a library called ${formatList(files)} on wasm`
      : kind === "binary"
        ? `executables called ${formatList(files)}`
        : files.every((file) => file.endsWith(".so"))
          ? `library files called ${formatList(files)}, ${formatList(files.map((file) => `${file.slice(0, -3)}.dylib`))} on macOS`
          : `library files called ${formatList(files)}`;
  const oneFile =
    files.length > 1
      ? ", which a file system that ignores case, as macOS's does by default, takes for one file,"
      : "";
  const uncached = [
    builds.length === 0
      ? undefined
      : `The build ${builds.length > 1 ? "targets" : "target"} of ${formatList(builds)} ${builds.length > 1 ? "run" : "runs"} uncached`,
    tests.length === 0
      ? undefined
      : `${tests.length > 1 ? "so do the test targets" : "so does the test target"} of ${formatList(tests)}, whose integration tests or benches run that executable`,
  ]
    .filter((part) => part !== undefined)
    .join(", and ");
  const where =
    directories.length > 1
      ? `Cargo's artifact directories ${formatList(directories)}, which lie one inside the other, so that the folders of a triple or a profile in one can be those of the other, and where`
      : `Cargo's artifact directory ${formatList(directories)}, where`;
  const rename =
    kind === "wasm"
      ? "rename the binary or library with the name key of its [[bin]] or [lib] table in Cargo.toml"
      : kind === "binary"
        ? "give one of the binaries another name, with the name key of its [[bin]] table in Cargo.toml"
        : "give one of the libraries another name, with the name key of its [lib] table in Cargo.toml";
  return [
    `nx-rust: the crates ${formatList(crates)} put ${what}${oneFile} into ${where} cargo keeps the file of the crate that it wrote last, so that a cached build of one crate could hold another crate's file.`,
    `${uncached}; their other targets stay cached.`,
    workspaces > 1
      ? `To cache them, ${rename}, or give each Cargo workspace an artifact directory of its own, none inside another, with build.target-dir in its .cargo/config.toml.`
      : `To cache them, ${rename}.`,
  ].join(" ");
}

function repositoryFolder(folder: string, repositoryRoot: string): string {
  for (const root of [repositoryRoot, realPath(repositoryRoot)]) {
    const path = relative(root, folder);
    if (!leavesFolder(path)) return path || ".";
  }
  return folder;
}
