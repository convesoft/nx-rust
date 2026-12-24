import type { TargetConfiguration } from "@nx/devkit";
import { statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { PackageVersion } from "../cargo/lockfile";
import type { CargoPackage } from "../cargo/metadata";
import { formatList, isRecord, pushMap } from "../common";
import { cargoDenyConfigurationFiles } from "../tools/optional-tools";
import { isBinaryTarget, producesArtifact } from "./artifact-kinds";
import type { NamedArtifact } from "./artifact-names";
import type { BuildRecordSource } from "./build-records";
import { CacheContext, CacheOptions, configureCaching } from "./caching";
import type { CargoWorkspace } from "./discovery";
import { type InputSubject, memberManifests } from "./inputs";
import { directoryPattern } from "./lockfile-task";
import type { TargetNames } from "./options";
import type { FeatureUnification } from "./settings";
import { hackCrateName, memberNames } from "./unification";
import { defaultWasmTarget, wasmPackageFolder, wasmTriple } from "./wasm";

export const cargoExecutor = "@convesoft/nx-rust:cargo";

// Separate executor name for output-producing targets so Nx batches and stores them apart from dependents (`ADR-TEST-AFTER-BUILD`).
export const cargoOutputsExecutor = "@convesoft/nx-rust:cargo-outputs";

export const outputsTargets: ReadonlySet<InferredTargetName> = new Set([
  "build",
  "napi-build",
  "wasm-build",
  "doc",
]);

/** Non-batched executor for workspace-level tasks (`lockfile`, `hakari-check`, `coverage-baseline`). */
export const lockfileExecutor = "@convesoft/nx-rust:lockfile";

/** Non-batched executor for `run` (`cargo run` takes a single package). */
export const runExecutor = "@convesoft/nx-rust:run";

export const releasePublishExecutor = "@convesoft/nx-rust:release-publish";
export const defaultFullCollectThreshold = 100;

/** Kept fixed because Nx release invokes this target by exact name; `targetNames` cannot rename it. */
export const releasePublishTarget = "nx-release-publish";

/** Inferred targets by default name (crate targets first, then workspace-project targets). */
export const inferredTargetNames = [
  "build",
  "check",
  "lint",
  "test",
  "fmt-check",
  "fmt",
  "bench",
  "run",
  "napi-build",
  "wasm-build",
  releasePublishTarget,
  "doc",
  "lockfile",
  "hakari-check",
  "audit",
  "deny",
  "update",
  "coverage-baseline",
] as const;

export type InferredTargetName = (typeof inferredTargetNames)[number];

export const compilingTargets: readonly InferredTargetName[] = [
  "build",
  "check",
  "lint",
  "test",
  "bench",
  "run",
  "napi-build",
  "wasm-build",
  "doc",
  "coverage-baseline",
];

export const allFeaturesConfiguration = "all-features";
export const targetCargoMetadataKey = "cargo";

/** Target metadata stored under {@link targetCargoMetadataKey} (kept out of Nx task hashes). */
export interface TargetCargoMetadata {
  target: InferredTargetName;
  locked: boolean;
  uncached?: string;
  triples?: string[];
  tripleProblem?: string;
  configuredPick?: string;
  artifactDirectory?: string;
  directoryVariables?: Record<string, string>;
  members?: PackageVersion[];
  digests?: PackageVersion[];
  /** True when the target hashes every workspace member's digest (resolved via the lockfile task's `members`). */
  everyDigest?: boolean;
  records?: BuildRecordSource;
  waitsForBuild?: boolean;
  waitsForBuilds?: string[];
  artifactFiles?: NamedArtifact[];
  napiAddon?: string;
  napiHost?: string;
  napiHeaderFile?: string;
  sharedLibrary?: string;
  testRunner?: "nextest";
  affectedTests?: true;
  /** What the option `junitFolder` of `test` starts from: relative to the repository, or absolute outside it. */
  junitRoot?: string;
  declaredFiles?: string[];
}

// `cargo test` rebuilds and uplifts crate binaries whenever there is a `test` target (even `test = false`,
// reachable via `--test`) or a `bench` target with `test !== false`; ignores `required-features` to stay a superset.
// @mara implements ADR-TEST-AFTER-BUILD
export function testReplacesExecutables(pkg: CargoPackage): boolean {
  return (
    pkg.targets.some(isBinaryTarget) &&
    pkg.targets.some(
      (target) =>
        target.kind.includes("test") || (target.kind.includes("bench") && target.test !== false),
    )
  );
}

export const cachedTargets: ReadonlySet<InferredTargetName> = new Set<InferredTargetName>([
  "build",
  "check",
  "lint",
  "test",
  "fmt-check",
  "napi-build",
  "wasm-build",
  "doc",
]);

export type TargetSubject = InputSubject;

const baseCrateTargets: readonly [InferredTargetName, string, Record<string, unknown>?][] = [
  ["build", "Builds the crate with cargo build."],
  ["check", "Checks the crate with cargo check.", { allTargets: true }],
  ["lint", "Lints the crate with cargo clippy.", { allTargets: true }],
  ["test", "Runs the tests of the crate."],
  ["fmt-check", "Checks the formatting of the crate with cargo fmt --check."],
  ["fmt", "Formats the crate with cargo fmt."],
];

// @mara implements REQ-INFERRED-TARGETS
// @mara implements ADR-NO-RUST-BUILD-DEPS
export function inferTargets(
  subject: InputSubject,
  context: CacheContext,
  locked = false,
  caching?: CacheOptions,
  targetNames: TargetNames = {},
): Map<InferredTargetName, TargetConfiguration> {
  const targets = new Map<InferredTargetName, TargetConfiguration>();
  const { pkg, workspace } = subject;
  const add = (
    inferred: InferredTargetName,
    description: string,
    extra: Partial<TargetConfiguration> = {},
  ) => {
    const { options = {}, ...rest } = extra;
    targets.set(inferred, { ...inferredTarget(inferred, description, options, locked), ...rest });
  };
  if (pkg !== undefined) {
    const kinds = new Set(pkg.targets.flatMap((target) => target.kind));
    for (const [name, description, options] of baseCrateTargets) {
      add(name, description, options ? { options } : {});
    }
    if (kinds.has("bench")) {
      add("bench", "Runs the benchmarks of the crate with cargo bench.", { parallelism: false });
    }
    if (kinds.has("bin")) {
      add("run", "Runs a binary of the crate with cargo run.", {
        executor: runExecutor,
        continuous: false,
      });
    }
    if (producesArtifact(subject, "napi")) {
      add(
        "napi-build",
        "Builds the crate's Node addon for the host with cargo build, and writes the .node file, its JS loader and its type definitions into the crate's folder.",
      );
    }
    if (producesArtifact(subject, "wasm")) {
      add(
        "wasm-build",
        `Builds the crate for ${wasmTriple} with cargo build, and writes the wasm package, the .wasm file with its JS glue and type definitions, into the crate's ${wasmPackageFolder} folder with the wasm-bindgen CLI.`,
        { options: { wasmTarget: defaultWasmTarget } },
      );
    }
    if (
      !(Array.isArray(pkg.publish) && pkg.publish.length === 0) &&
      hackCrateName(workspace.report.workspace_root, memberNames(workspace)) !== pkg.name
    ) {
      add(
        releasePublishTarget,
        "Publishes the crate with cargo publish, with one call for the crates of its Cargo workspace and registry that nx release publish publishes together.",
        { executor: releasePublishExecutor },
      );
    }
  }
  if (subject.isWorkspaceProject) {
    const lockfile = "{projectRoot}/Cargo.lock";
    const manifest = "{projectRoot}/Cargo.toml";
    add("doc", "Documents the members of the Cargo workspace with cargo doc.", {
      options: { noDeps: true },
    });
    add(
      "lockfile",
      "Lets cargo update --workspace bring Cargo.lock up to date and writes a digest of each member's locked dependencies.",
      { executor: lockfileExecutor },
    );
    if (caching?.settings.featureUnification === "hakari") {
      add(
        "hakari-check",
        "Checks that the hack crate of cargo-hakari is current, with cargo hakari generate --diff and cargo hakari manage-deps --dry-run.",
        { executor: lockfileExecutor },
      );
    }
    add("audit", "Checks Cargo.lock for security advisories with cargo audit.", {
      inputs: [lockfile, manifest, "{projectRoot}/.cargo/audit.toml"],
    });
    if (hasCargoDenyConfiguration(workspace)) {
      add("deny", "Checks the dependencies of the Cargo workspace with cargo deny check.", {
        inputs: [
          lockfile,
          manifest,
          ...cargoDenyConfigurationFiles.map((file) => `{projectRoot}/${file}`),
          ...memberManifests(workspace, context.repositoryRoot),
        ],
      });
    }
    add("update", "Updates Cargo.lock with cargo update.", { inputs: [lockfile, manifest] });
    if (caching?.settings.affectedTests === true) {
      add(
        "coverage-baseline",
        "Brings the coverage baseline of the affected tests up to date with cargo affected collect, and writes the record of the context it collected in.",
        {
          options: { fullCollectThreshold: defaultFullCollectThreshold },
          executor: lockfileExecutor,
        },
      );
    }
  }
  configureCaching(targets, subject, context, caching);
  const test = targets.get("test");
  const testMetadata = test?.metadata?.[targetCargoMetadataKey] as TargetCargoMetadata | undefined;
  if (testMetadata !== undefined && caching?.settings.testRunner === "nextest") {
    testMetadata.testRunner = "nextest";
  }
  if (testMetadata !== undefined && caching?.settings.affectedTests === true) {
    testMetadata.affectedTests = true;
    const declared = caching.settings.added.fileInputs.flatMap((input) =>
      isRecord(input) && "fileset" in input && typeof input.fileset === "string"
        ? [input.fileset]
        : [],
    );
    if (declared.length > 0) testMetadata.declaredFiles = declared;
  }
  const builds =
    pkg === undefined
      ? []
      : testBuilds(
          subject,
          context.repositoryRoot,
          caching?.settings.featureUnification ?? "workspace-build",
        );
  if (pkg !== undefined && test !== undefined && builds.length > 0) {
    const build = targetNames.build ?? "build";
    const own = builds.includes(subject.root);
    const others = builds.filter((root) => root !== subject.root);
    test.dependsOn = [
      ...(test.dependsOn ?? []),
      ...(own ? [{ target: build }] : []),
      ...(others.length > 0 ? [{ projects: others.map(directoryPattern), target: build }] : []),
    ];
    if (testMetadata !== undefined) {
      if (own) testMetadata.waitsForBuild = true;
      testMetadata.waitsForBuilds = builds;
    }
  }
  return targets;
}

// Under `workspace-build`, a grouped `cargo test` selects the whole workspace and uplifts binaries
// for every member matching `testReplacesExecutables`; under `hakari`/`cargo` (`-p`), only the crate itself.
// @mara implements ADR-WORKSPACE-TEST-EXECUTABLES
export function testBuilds(
  subject: InputSubject,
  repositoryRoot: string,
  strategy: FeatureUnification = "workspace-build",
): string[] {
  const crates =
    strategy === "workspace-build"
      ? subject.workspace.members
      : subject.pkg === undefined
        ? []
        : [subject.pkg];
  return crates
    .filter(testReplacesExecutables)
    .map((member) => relative(repositoryRoot, dirname(member.manifest_path)) || ".")
    .map((root) => root.split(sep).join("/"))
    .sort();
}

// @mara implements REQ-TARGET-NAMES
export function nameTargets<P extends { name: string; manifest: string }>(
  projects: readonly { project: P; targets: Map<InferredTargetName, TargetConfiguration> }[],
  targetNames: TargetNames,
): Record<string, TargetConfiguration>[] {
  const collisions: string[] = [];
  const named = projects.map(({ project, targets }) => {
    const byName = new Map<string, InferredTargetName[]>();
    for (const inferred of targets.keys()) {
      pushMap(byName, targetNames[inferred] ?? inferred, inferred);
    }
    for (const [name, inferred] of byName) {
      if (inferred.length > 1) {
        collisions.push(
          `- the project "${project.name}" (${project.manifest}): ${formatList(inferred.map((target) => `\`${target}\``))} would ${inferred.length === 2 ? "both" : "all"} be called "${name}"`,
        );
      }
    }
    return Object.fromEntries(
      [...targets].map(([inferred, configuration]) => [
        targetNames[inferred] ?? inferred,
        configuration,
      ]),
    );
  });
  if (collisions.length > 0) {
    throw new Error(
      [
        `"targetNames" in the options of the @convesoft/nx-rust entry in nx.json gives two inferred targets of one project the same name, and a project can have only one target of each name:`,
        ...collisions,
        `Change "targetNames" so that every inferred target keeps a name of its own.`,
      ].join("\n"),
    );
  }
  return named;
}

function inferredTarget(
  inferred: InferredTargetName,
  description: string,
  options: Record<string, unknown>,
  locked: boolean,
): TargetConfiguration {
  const metadata: TargetCargoMetadata = { target: inferred, locked };
  return {
    executor: outputsTargets.has(inferred) ? cargoOutputsExecutor : cargoExecutor,
    options,
    ...(compilingTargets.includes(inferred)
      ? { configurations: { [allFeaturesConfiguration]: { allFeatures: true } } }
      : {}),
    cache: cachedTargets.has(inferred),
    metadata: {
      description,
      technologies: ["cargo"],
      [targetCargoMetadataKey]: metadata,
    },
  };
}

function hasCargoDenyConfiguration(workspace: CargoWorkspace): boolean {
  return cargoDenyConfigurationFiles.some((file) => {
    try {
      return statSync(join(workspace.report.workspace_root, file)).isFile();
    } catch {
      return false;
    }
  });
}
