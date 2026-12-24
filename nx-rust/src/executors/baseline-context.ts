import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorCode, formatList, isRecord, messageOf } from "../common";
import { isNextestToolchainCommand } from "../graph/inputs";
import { recordedProbe } from "../graph/script-input";
import type { CargoTargetOptions } from "./command";
import { contextRecordFile } from "./test-mode";

export { contextRecordFile };

// Prefixes hashed by nextest's toolchain input (`CARGO_TARGET_DIR` excluded: artifact path only).
const contextVariablePrefixes = ["CARGO_PROFILE_", "CARGO_TARGET_", "NEXTEST_"] as const;

// How nextest schedules a run, which changes neither the build, the set of tests nor the code that
// a test reaches. They stay in the cache key of `test`, because they can change a test's result.
const schedulingVariables: ReadonlySet<string> = new Set([
  "NEXTEST_TEST_THREADS",
  "NEXTEST_RETRIES",
]);

/** Whether a variable belongs to the context by its name alone, without a declared `env` input. */
export function isContextVariable(name: string): boolean {
  return (
    name !== "CARGO_TARGET_DIR" &&
    !schedulingVariables.has(name) &&
    contextVariablePrefixes.some((prefix) => name.startsWith(prefix))
  );
}

// Hashed by Nx/plugin without affecting compilation or test behavior.
const notContext = new Set(["NX_CLOUD_ENCRYPTION_KEY", "NX_RUST_RUN_ID"]);

export interface BaselineContext {
  version: 2;
  cargo: {
    features: string[];
    allFeatures: boolean;
    noDefaultFeatures: boolean;
    profile: string | null;
    target: string | null;
  };
  triple: string;
  env: Record<string, string | null>;
  runtime: Record<string, string>;
  /** Crates whose started binaries the coverage follows; absent without `executableCoverage`. */
  executables?: string[];
  /** Digest of the cargo-affected that collected with `executableCoverage`. */
  collector?: string;
  /** Whether registry and git dependencies were built without instrumentation. */
  skipDependencyCoverage?: true;
}

// Excluded from context records because the test selector verifies the mode key separately.
export function isTestModeCommand(command: string): boolean {
  return command.includes("print-test-mode.js");
}

export function contextRuntimeCommands(commands: Iterable<string>): string[] {
  return [...new Set(Array.from(commands, (c) => recordedProbe(c)?.command ?? c))]
    .filter((c) => !isTestModeCommand(c))
    .sort();
}

export function runtimeContext(
  commands: readonly string[],
  repositoryRoot: string,
  env: NodeJS.ProcessEnv,
): { runtime: Record<string, string> } | { problem: string } {
  const runtime: Record<string, string> = {};
  const unscheduled = Object.fromEntries(
    Object.entries(env).filter(([name]) => !schedulingVariables.has(name)),
  );
  for (const command of commands) {
    const run = spawnSync("sh", ["-c", command], {
      cwd: repositoryRoot,
      // Only the plugin's own list of variables leaves them out: a declared command can depend on them.
      env: isNextestToolchainCommand(command) ? unscheduled : env,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (run.error !== undefined || run.status !== 0) {
      return {
        problem: `the runtime input \`${command}\` ${run.error === undefined ? `exited with status ${run.status}` : `could not run (${run.error.message})`}, so the plugin cannot compare it with the baseline's`,
      };
    }
    runtime[command] = sha256(run.stdout);
  }
  return { runtime };
}

export function cargoContext(options: CargoTargetOptions): BaselineContext["cargo"] {
  return {
    features: [...new Set(options.features ?? [])].sort(),
    allFeatures: options.allFeatures === true,
    noDefaultFeatures: options.noDefaultFeatures === true,
    profile: options.profile ?? null,
    target: options.targetTriple ?? null,
  };
}

export function contextVariables(names: Iterable<string>, env: NodeJS.ProcessEnv): string[] {
  const all = new Set<string>(names);
  for (const name of Object.keys(env)) {
    if (env[name] !== undefined && isContextVariable(name)) all.add(name);
  }
  return [...all].filter((name) => !notContext.has(name)).sort();
}

export function environmentContext(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): Record<string, string | null> {
  return Object.fromEntries(
    names.map((name) => [name, env[name] === undefined ? null : sha256(env[name])]),
  );
}

/** Gathers environment and runtime inputs from inspected tasks into a `BaselineContext`. */
export function buildBaselineContext(
  options: CargoTargetOptions,
  triple: string,
  taskInputs: Iterable<{ environment: readonly string[]; runtime: readonly string[] }>,
  repositoryRoot: string,
  env: NodeJS.ProcessEnv,
): { context: BaselineContext } | { problem: string } {
  const names = new Set<string>();
  const commands = new Set<string>();
  for (const inputs of taskInputs) {
    for (const name of inputs.environment) names.add(name);
    for (const command of inputs.runtime) commands.add(command);
  }
  // Re-evaluate runtime inputs as Nx hashes them (`ADR-AFFECTED-BASELINE-CONTEXT`).
  const runtime = runtimeContext(contextRuntimeCommands(commands), repositoryRoot, env);
  if ("problem" in runtime) return runtime;
  return {
    context: {
      version: 2,
      cargo: cargoContext(options),
      triple,
      env: environmentContext(contextVariables(names, env), env),
      runtime: runtime.runtime,
    },
  };
}

export function writeContextRecord(workspaceRoot: string, context: BaselineContext): void {
  const file = join(workspaceRoot, contextRecordFile);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(context, null, 2)}\n`);
}

export function readContextRecord(
  workspaceRoot: string,
): { context: BaselineContext } | { problem: string } {
  const fail = (problem: string) => ({ problem });
  let text: string;
  try {
    text = readFileSync(join(workspaceRoot, contextRecordFile), "utf8");
  } catch (error) {
    return fail(
      errorCode(error) === "ENOENT"
        ? `the baseline has no record of the context it was collected in (${contextRecordFile}), which the collection target writes after a successful collection`
        : `the record of the baseline's context, ${contextRecordFile}, cannot be read (${messageOf(error)})`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return fail(`the record of the baseline's context, ${contextRecordFile}, is no JSON`);
  }
  const record = isRecord(data) ? data : undefined;
  if (record?.version === 1) {
    return fail(
      `the record of the baseline's context, ${contextRecordFile}, is of the form of version 1, which holds no runtime inputs; collect the baseline again`,
    );
  }
  const cargo = isRecord(record?.cargo) ? record.cargo : undefined;
  if (
    record?.version !== 2 ||
    typeof record.triple !== "string" ||
    cargo === undefined ||
    !Array.isArray(cargo.features) ||
    !cargo.features.every((feature) => typeof feature === "string") ||
    typeof cargo.allFeatures !== "boolean" ||
    typeof cargo.noDefaultFeatures !== "boolean" ||
    !(cargo.profile === null || typeof cargo.profile === "string") ||
    !(cargo.target === null || typeof cargo.target === "string") ||
    !isStringRecord(record.env, true) ||
    !isStringRecord(record.runtime, false) ||
    !(record.skipDependencyCoverage === undefined || record.skipDependencyCoverage === true) ||
    !(record.collector === undefined || typeof record.collector === "string") ||
    !(
      record.executables === undefined ||
      (Array.isArray(record.executables) &&
        record.executables.every((crate) => typeof crate === "string"))
    )
  ) {
    return fail(
      `the record of the baseline's context, ${contextRecordFile}, is not of the form that this version of @convesoft/nx-rust writes`,
    );
  }
  return { context: record as unknown as BaselineContext };
}

/** Describes differences between a recorded baseline context and the current run's context. */
// @mara implements REQ-SELECTION-SAFETY
// @mara implements ADR-AFFECTED-BASELINE-CONTEXT
export function contextDifferences(record: BaselineContext, current: BaselineContext): string[] {
  const differences: string[] = [];
  const option = (name: string, collected: unknown, now: unknown) => {
    if (JSON.stringify(collected) !== JSON.stringify(now)) {
      differences.push(`${name} (${show(collected)} at the collection, ${show(now)} now)`);
    }
  };
  option("--features", record.cargo.features, current.cargo.features);
  option("--all-features", record.cargo.allFeatures, current.cargo.allFeatures);
  option("--no-default-features", record.cargo.noDefaultFeatures, current.cargo.noDefaultFeatures);
  option("the profile", record.cargo.profile, current.cargo.profile);
  option("--target", record.cargo.target, current.cargo.target);
  option("the target triple", record.triple, current.triple);
  const names = new Set([
    ...Object.keys(current.env),
    ...Object.keys(record.env).filter(isContextVariable),
  ]);
  const variables = [...names]
    .sort()
    .filter(
      (name) => (record.env[name] ?? null) !== (current.env[name] ?? null) || !(name in record.env),
    );
  if (variables.length > 0) {
    differences.push(
      `the ${variables.length === 1 ? "variable" : "variables"} ${formatList(variables)}`,
    );
  }
  const commands = Object.keys(current.runtime)
    .sort()
    .filter((command) => record.runtime[command] !== current.runtime[command]);
  if (commands.length > 0) {
    differences.push(
      `the output of the runtime ${commands.length === 1 ? "input" : "inputs"} ${formatList(commands.map((command) => `\`${command}\``))}`,
    );
  }
  return differences;
}

function isStringRecord(value: unknown, nullable: boolean): boolean {
  return (
    isRecord(value) &&
    Object.values(value).every((v) => typeof v === "string" || (nullable && v === null))
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function show(value: unknown): string {
  if (value === null || value === false) return "none";
  if (value === true) return "set";
  return Array.isArray(value) ? (value.length === 0 ? "none" : value.join(",")) : String(value);
}
