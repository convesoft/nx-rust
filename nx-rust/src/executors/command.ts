import type { TestRunner } from "../graph/settings";
import { compilingTargets, type InferredTargetName, inferredTargetNames } from "../graph/targets";
import { wasmTriple } from "../graph/wasm";

export interface CargoTargetOptions {
  features?: string[];
  allFeatures?: boolean;
  noDefaultFeatures?: boolean;
  profile?: string;
  targetTriple?: string;
  allTargets?: boolean;
  noDeps?: boolean;
  bin?: string;
  args?: string;
  test?: string;
  affectedTests?: boolean;
  wasmTarget?: string;
  fullCollect?: boolean;
  diffOnly?: boolean;
  fullCollectThreshold?: number;
  separateBuildDir?: boolean;
  executableCoverage?: boolean;
  skipDependencyCoverage?: boolean;
  pluginVersion?: string;
  /** The folder of the crate's JUnit report, below `<artifact directory>/nx-rust`. */
  junitFolder?: string;
}

export type TargetOptionName = keyof CargoTargetOptions;

// Host-only in v1 (`ADR-V1-SCOPE`): `test`, `coverage-baseline`, `napi-build`; `wasm-build` always targets `wasmTriple`.
const tripleTargets = compilingTargets.filter(
  (t) => t !== "test" && t !== "coverage-baseline" && t !== "napi-build" && t !== "wasm-build",
);
const compilingSet = new Set(compilingTargets);
const testOnly = new Set<InferredTargetName>(["test"]);
const runOnly = new Set<InferredTargetName>(["run"]);
const baselineOnly = new Set<InferredTargetName>(["coverage-baseline"]);

// @mara implements REQ-METADATA-OVERRIDES
export const optionTargets: Readonly<Record<TargetOptionName, ReadonlySet<InferredTargetName>>> = {
  features: compilingSet,
  allFeatures: compilingSet,
  noDefaultFeatures: compilingSet,
  profile: compilingSet,
  targetTriple: new Set(tripleTargets),
  allTargets: new Set(["check", "lint"]),
  noDeps: new Set(["doc"]),
  bin: runOnly,
  args: runOnly,
  test: testOnly,
  affectedTests: testOnly,
  wasmTarget: new Set(["wasm-build"]),
  fullCollect: baselineOnly,
  diffOnly: baselineOnly,
  fullCollectThreshold: baselineOnly,
  separateBuildDir: baselineOnly,
  executableCoverage: baselineOnly,
  skipDependencyCoverage: baselineOnly,
  pluginVersion: new Set(inferredTargetNames),
  junitFolder: testOnly,
};

export const pluginVersionOption = "pluginVersion" satisfies TargetOptionName;

export const junitFolderOption = "junitFolder" satisfies TargetOptionName;

/** Options that only the plugin sets, with the reason that its messages give. */
export const pluginOptions: ReadonlyMap<string, string> = new Map([
  [
    pluginVersionOption,
    "it carries the plugin's version into the cache key, and another value would take its place, so that Nx could restore results of another version of the plugin",
  ],
  [
    junitFolderOption,
    "it names the folder that keeps the JUnit reports of one configuration, and with another value a run could replace, or Nx restore, the report of another",
  ],
]);

// @mara implements REQ-TEST-RUNNER
// @mara implements REQ-BATCHING
export function selectedTestTarget(
  target: InferredTargetName,
  options: CargoTargetOptions,
): string | undefined {
  return target === "test" ? options.test : undefined;
}

export function targetTakes(target: InferredTargetName, name: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(optionTargets, name) &&
    optionTargets[name as TargetOptionName].has(target)
  );
}

export interface CrateSelection {
  name: string;
  spec?: string;
}

export interface CommandSubject {
  target: InferredTargetName;
  crates?: readonly CrateSelection[];
  locked: boolean;
  binaryArguments?: readonly string[];
  workspaceUnification?: boolean;
  workspace?: boolean;
  testRunner?: TestRunner;
}

const compilingCrateTargets: ReadonlySet<InferredTargetName> = new Set([
  "build",
  "check",
  "lint",
  "test",
  "napi-build",
  "wasm-build",
]);

export function selectsWorkspace(target: InferredTargetName): boolean {
  return compilingCrateTargets.has(target);
}

const crateCommands: Partial<Record<InferredTargetName, readonly string[]>> = {
  build: ["build"],
  "napi-build": ["build"],
  // `--lib`: a binary built for wasm32 would overwrite `<name>.wasm`.
  "wasm-build": ["build", "--lib"],
  check: ["check"],
  lint: ["clippy"],
  test: ["test"],
  "fmt-check": ["fmt", "--check"],
  fmt: ["fmt"],
  bench: ["bench"],
  run: ["run"],
};

export const hakariCheckSteps: readonly (readonly string[])[] = [
  ["hakari", "generate", "--diff"],
  ["hakari", "manage-deps", "--dry-run"],
];

const staticWorkspaceCommands: Partial<Record<InferredTargetName, readonly string[]>> = {
  "hakari-check": hakariCheckSteps[0],
  audit: ["audit"],
  update: ["update"],
};

// Pass both `--config` and `-Zfeature-unification` so stable Cargo fails loudly instead of compiling with narrowed features.
// @mara implements REQ-STABLE-FEATURES
export const workspaceUnificationFlags: readonly string[] = [
  "--config",
  'resolver.feature-unification="workspace"',
  "-Zfeature-unification",
];

const flag = (on: boolean | undefined, name: string): string[] => (on === true ? [name] : []);
const opt = (name: string, value: string | undefined): string[] =>
  value !== undefined ? [name, value] : [];
const takenOptions = (
  target: InferredTargetName,
  options: CargoTargetOptions,
): CargoTargetOptions =>
  Object.fromEntries(Object.entries(options).filter(([name]) => targetTakes(target, name)));
const unificationFlags = (subject: CommandSubject): string[] =>
  subject.workspaceUnification === true ? [...workspaceUnificationFlags] : [];

export function cargoArguments(subject: CommandSubject, options: CargoTargetOptions): string[] {
  const { target, crates, locked } = subject;
  const taken = takenOptions(target, options);
  if (target === "test" && subject.testRunner === "nextest") {
    return nextestArguments(subject, taken);
  }
  const crateCommand = crateCommands[target];
  if (crateCommand !== undefined) {
    if (!crates?.length) {
      throw new Error(`The target "${target}" runs for a crate, and the project has none.`);
    }
    const formatting = target === "fmt" || target === "fmt-check";
    const binaryArguments = target === "run" ? (subject.binaryArguments ?? []) : [];
    const workspace = subject.workspace === true && selectsWorkspace(target);
    return [
      ...crateCommand,
      ...flag(taken.allTargets, "--all-targets"),
      // Artifact targets always emit JSON so the plugin reads Cargo's reported library path.
      ...(crates.length > 1 || workspace || reportsLibrary(target)
        ? sharedCommandFlags(target)
        : []),
      ...(workspace ? ["--workspace"] : crateSelection(target, crates)),
      ...opt("--test", taken.test),
      ...compilingFlags(taken),
      ...(target === "wasm-build" ? ["--target", wasmTriple] : []),
      ...(formatting ? [] : unificationFlags(subject)),
      ...opt("--bin", taken.bin),
      ...flag(locked && !formatting, "--locked"),
      ...(binaryArguments.length > 0 ? ["--", ...binaryArguments] : []),
    ];
  }
  if (target === "doc") {
    return [
      "doc",
      ...flag(taken.noDeps, "--no-deps"),
      "--workspace",
      ...compilingFlags(taken),
      ...unificationFlags(subject),
      ...flag(locked, "--locked"),
    ];
  }
  if (target === "deny") return ["deny", ...flag(locked, "--locked"), "check"];
  if (target === "lockfile") return ["update", "--workspace", ...flag(locked, "--locked")];
  const workspaceCommand = staticWorkspaceCommands[target];
  if (workspaceCommand !== undefined) return [...workspaceCommand];
  throw new Error(`nx-rust has no command for the target "${target}".`);
}

export function sharedCommandFlags(target: InferredTargetName): string[] {
  if (target === "test") return ["--no-fail-fast"];
  return compilingCrateTargets.has(target) ? ["--keep-going", "--message-format=json"] : [];
}

export function reportsLibrary(target: InferredTargetName): boolean {
  return target === "napi-build" || target === "wasm-build";
}

export function selectsBySpecification(target: InferredTargetName): boolean {
  return crateCommands[target] !== undefined && target !== "fmt" && target !== "fmt-check";
}

// Package ID specs avoid bare-name ambiguity with dependencies; `cargo fmt` only accepts bare names.
// @mara implements REQ-INFERRED-TARGETS
export function crateSelection(
  target: InferredTargetName,
  crates: readonly CrateSelection[],
): string[] {
  const bySpecification = selectsBySpecification(target);
  return crates.flatMap(({ name, spec }) => {
    if (!bySpecification) return ["-p", name];
    if (spec === undefined) {
      throw new Error(
        `The target "${target}" selects the crate ${name} by its specification, and it has none.`,
      );
    }
    return ["-p", spec];
  });
}

// Uses `--no-tests=pass` (avoiding exit 4 on crates with no tests) and `--cargo-profile` (preserving nextest's own `--profile` and default filter).
function nextestArguments(subject: CommandSubject, taken: CargoTargetOptions): string[] {
  const crates = subject.crates ?? [];
  if (crates.length === 0) {
    throw new Error('The target "test" runs for a crate, and the project has none.');
  }
  const workspace = subject.workspace === true;
  return [
    "nextest",
    "run",
    ...flag(workspace, "--workspace"),
    ...flag(crates.length > 1 || workspace, "--no-fail-fast"),
    "--no-tests=pass",
    ...(workspace ? nextestFiltersets(crates.map((c) => c.name)) : crateSelection("test", crates)),
    ...opt("--test", taken.test),
    ...compilingFlags(taken, "--cargo-profile"),
    ...unificationFlags(subject),
    ...flag(subject.locked, "--locked"),
  ];
}

// Linux refuses single argv entries over 128 KiB; split `-E` filtersets at 64 KiB.
export const maxFiltersetBytes = 64 * 1024;

export function nextestFiltersets(packages: readonly string[]): string[] {
  const parts: string[] = [];
  let current = "";
  for (const name of packages) {
    const term = `package(=${name})`;
    const joined = current === "" ? term : `${current} | ${term}`;
    if (current !== "" && Buffer.byteLength(joined) > maxFiltersetBytes) {
      parts.push(current);
      current = term;
    } else {
      current = joined;
    }
  }
  if (current !== "") parts.push(current);
  return parts.flatMap((part) => ["-E", part]);
}

export const nextestToolName = "nx-rust";

export function withToolConfiguration(args: readonly string[], file: string): string[] {
  return [
    ...args.slice(0, 2),
    "--tool-config-file",
    `${nextestToolName}:${file}`,
    ...args.slice(2),
  ];
}

export function compilingFlags(taken: CargoTargetOptions, profileFlag = "--profile"): string[] {
  const features = taken.features ?? [];
  return [
    ...(features.length > 0 ? ["--features", features.join(",")] : []),
    ...flag(taken.allFeatures, "--all-features"),
    ...flag(taken.noDefaultFeatures, "--no-default-features"),
    ...opt(profileFlag, taken.profile),
    ...opt("--target", taken.targetTriple),
  ];
}

export type StepKind = "command" | "tests-build" | "test-binaries" | "doctests" | "nextest";

export interface CargoStep {
  kind: StepKind;
  args: string[];
  listArgs?: string[];
}

export function runsNextest(step: CargoStep): boolean {
  return step.args[0] === "nextest" && step.args[1] === "run";
}

export function nextestListArguments(runArgs: readonly string[]): string[] {
  return [
    "nextest",
    "list",
    "--message-format",
    "json",
    ...runArgs.slice(2).filter((arg) => arg !== "--no-fail-fast" && !arg.startsWith("--no-tests")),
  ];
}

export interface SelectingRunner {
  host: string;
  command: readonly string[];
}

// @mara implements REQ-DOCTESTS
export function cargoSteps(
  subject: CommandSubject,
  options: CargoTargetOptions,
  runner?: SelectingRunner,
): CargoStep[] {
  if (subject.target === "hakari-check") {
    return hakariCheckSteps.map((args) => ({ kind: "command", args: [...args] }));
  }
  if (
    subject.target !== "test" ||
    (subject.testRunner !== "nextest" && subject.workspace !== true)
  ) {
    return [{ kind: "command", args: cargoArguments(subject, options) }];
  }
  const taken = takenOptions("test", options);
  const crates = subject.crates ?? [];
  const shared = subject.workspace === true || crates.length > 1;
  if (taken.test !== undefined && shared) {
    throw new Error(
      "A test task with the test option runs in a group of one crate, which selects that crate alone.",
    );
  }
  if (subject.testRunner === "nextest") {
    const args = cargoArguments(subject, options);
    const run: CargoStep = shared
      ? { kind: "nextest", args, listArgs: nextestListArguments(args) }
      : { kind: "command", args };
    // Plain `cargo test --test <name>` runs no doctests, and `cargo test --doc` rejects `--test`.
    if (taken.test !== undefined) return [run];
    return [
      run,
      {
        kind: "doctests",
        args: [
          "test",
          ...(subject.workspace === true ? ["--workspace"] : crateSelection("test", crates)),
          "--doc",
          ...flag(shared, "--no-fail-fast"),
          ...compilingFlags(taken),
          ...unificationFlags(subject),
          ...flag(subject.locked, "--locked"),
        ],
      },
    ];
  }
  if (runner === undefined) {
    throw new Error("A test group that selects the whole workspace needs the selecting runner.");
  }
  const tail = [...compilingFlags(taken), ...flag(subject.locked, "--locked")];
  const toml = `[${runner.command.map((word) => JSON.stringify(word)).join(", ")}]`;
  return [
    { kind: "tests-build", args: ["test", "--workspace", "--no-run", ...tail] },
    {
      kind: "test-binaries",
      args: [
        "test",
        "--workspace",
        "--tests",
        "--no-fail-fast",
        "--message-format=json-render-diagnostics",
        ...tail,
        "--config",
        `target.${runner.host}.runner=${toml}`,
      ],
    },
    { kind: "doctests", args: ["test", "--workspace", "--doc", "--no-fail-fast", ...tail] },
  ];
}
