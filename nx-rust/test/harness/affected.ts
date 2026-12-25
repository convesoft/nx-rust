import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { contextTriple } from "../../src/executors/affected-run";
import {
  type BaselineContext,
  contextRuntimeCommands,
  contextVariables,
  environmentContext,
  runtimeContext,
  writeContextRecord,
} from "../../src/executors/baseline-context";
import { environmentVariables } from "../../src/graph/inputs";
import { cargoToolFolder, testEnvironment } from "./environment";
import type { FixtureWorkspace } from "./workspace";

export function cargoAffectedFolder(): string | undefined {
  return cargoToolFolder("cargo-affected", "NX_RUST_TEST_CARGO_AFFECTED");
}

function llvmMajor(output: string): string | undefined {
  return /LLVM version:?\s+(\d+)/.exec(output)?.[1];
}

/**
 * Finds `llvm-cov` and `llvm-profdata` matching the active toolchain's LLVM major version
 * (from `NX_RUST_TEST_LLVM_TOOLS` or rustc's sysroot, never an arbitrary `PATH` entry).
 */
export function llvmTools(): { folder: string } | { problem: string } {
  const env = testEnvironment();
  const rustc = spawnSync("rustc", ["-vV"], { env, encoding: "utf8" });
  const toolchainLlvm = llvmMajor(rustc.stdout ?? "");
  const host = /^host: (\S+)$/m.exec(rustc.stdout ?? "")?.[1];
  const named = process.env.NX_RUST_TEST_LLVM_TOOLS;
  let folder: string;
  if (named) {
    folder = named;
  } else {
    const sysroot = spawnSync("rustc", ["--print", "sysroot"], { env, encoding: "utf8" });
    if (sysroot.status !== 0 || host === undefined) {
      return {
        problem: "rustc cannot name its sysroot and host, where the llvm-tools component lies",
      };
    }
    folder = join(sysroot.stdout.trim(), "lib", "rustlib", host, "bin");
  }
  for (const tool of ["llvm-cov", "llvm-profdata"]) {
    if (!existsSync(join(folder, tool))) {
      return {
        problem: `${tool} of the llvm-tools component of the toolchain that rustc resolves to (${rustc.stdout?.split("\n")[0] ?? "unknown"}) is not in ${folder}, and NX_RUST_TEST_LLVM_TOOLS names no other folder`,
      };
    }
  }
  const toolLlvm = llvmMajor(
    spawnSync(join(folder, "llvm-cov"), ["--version"], { env, encoding: "utf8" }).stdout ?? "",
  );
  if (toolLlvm === undefined || toolLlvm !== toolchainLlvm) {
    return {
      problem: `llvm-cov in ${folder} is of LLVM ${toolLlvm ?? "unknown"}, and the toolchain that rustc resolves to uses LLVM ${toolchainLlvm ?? "unknown"}, so it cannot read that toolchain's coverage`,
    };
  }
  return { folder };
}

/** Stand-in `cargo-affected` binary for testing plugin handling of status/collect without coverage collection. */
export class StubCargoAffected {
  readonly folder = mkdtempSync(join(tmpdir(), "nx-rust-affected-stub-"));
  readonly report = join(this.folder, "report.json");
  readonly log = join(this.folder, "calls.log");
  readonly collectLog = join(this.folder, "collect.log");

  constructor() {
    const script = join(this.folder, "cargo-affected");
    writeFileSync(
      script,
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const args = process.argv.slice(2);",
        'if (process.env.NX_RUST_STUB_AFFECTED_LOG) fs.appendFileSync(process.env.NX_RUST_STUB_AFFECTED_LOG, JSON.stringify(args) + "\\n");',
        'const affected = path.join(process.cwd(), "target", "affected");',
        'if (args[1] === "collect") {',
        '  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("GIT_CONFIG_") || name === "CARGO_BUILD_BUILD_DIR"));',
        '  const present = ["coverage.db", "coverage.db-wal", "coverage.db-shm", "nx-rust-context.json"].filter((name) => fs.existsSync(path.join(affected, name)));',
        '  if (process.env.NX_RUST_STUB_COLLECT_LOG) fs.appendFileSync(process.env.NX_RUST_STUB_COLLECT_LOG, JSON.stringify({ args, env, present }) + "\\n");',
        "  if (process.env.NX_RUST_STUB_COLLECT_DB) {",
        "    fs.mkdirSync(affected, { recursive: true });",
        '    fs.copyFileSync(process.env.NX_RUST_STUB_COLLECT_DB, path.join(affected, "coverage.db"));',
        "  }",
        '  if (process.env.NX_RUST_STUB_COLLECT_WRITE) fs.writeFileSync(process.env.NX_RUST_STUB_COLLECT_WRITE, "ok");',
        '  process.stderr.write("stub cargo-affected collect\\n");',
        '  process.exit(Number(process.env.NX_RUST_STUB_COLLECT_STATUS || "0"));',
        "} else {",
        '  if (process.env.NX_RUST_STUB_STATUS_WRITE) fs.writeFileSync(process.env.NX_RUST_STUB_STATUS_WRITE, "ok");',
        "  if (process.env.NX_RUST_STUB_STATUS_REMOVE) fs.unlinkSync(process.env.NX_RUST_STUB_STATUS_REMOVE);",
        '  const at = args.indexOf("--report-json");',
        "  if (at !== -1 && process.env.NX_RUST_STUB_AFFECTED_REPORT) fs.copyFileSync(process.env.NX_RUST_STUB_AFFECTED_REPORT, args[at + 1]);",
        '  process.stderr.write("stub cargo-affected\\n");',
        '  process.exit(Number(process.env.NX_RUST_STUB_AFFECTED_STATUS || "0"));',
        "}",
        "",
      ].join("\n"),
    );
    chmodSync(script, 0o755);
  }

  env(status = 0): Record<string, string> {
    return {
      NX_RUST_STUB_AFFECTED_REPORT: this.report,
      NX_RUST_STUB_AFFECTED_LOG: this.log,
      NX_RUST_STUB_AFFECTED_STATUS: String(status),
      NX_RUST_STUB_COLLECT_LOG: this.collectLog,
    };
  }

  collections(): { args: string[]; env: Record<string, string>; present: string[] }[] {
    return readJsonLines(this.collectLog);
  }

  writeReport(report: object): void {
    writeFileSync(this.report, JSON.stringify(report));
  }

  calls(): string[][] {
    return readJsonLines(this.log);
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

function readJsonLines<T>(file: string): T[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as T)
    : [];
}

/** Builds a cargo-affected 0.4.1 schema-1 status report. */
export function affectedReport(options: {
  status?: string;
  collect: { sha: string; relation?: string; commitsAhead?: number }[];
  changed: { path: string; tracked: boolean }[];
  selected: { binary: string; test: string }[] | null;
  differingLabels?: string[];
}): object {
  return {
    schema_version: 1,
    cargo_affected_version: "0.4.1",
    command: "status",
    cache: {
      status: options.status ?? "hit-exact",
      current_fingerprint: "fp1",
      current_components: [],
      stored_fingerprints: [
        {
          fingerprint: "e".repeat(64),
          last_seen: "2026-11-16T20:58:35Z",
          diff_count: options.differingLabels?.length ?? 0,
          differing_labels: options.differingLabels ?? [],
        },
      ],
      collect_shas: options.collect.map(({ sha, relation, commitsAhead }) => ({
        sha,
        relation: relation ?? "equal",
        ...(commitsAhead === undefined ? {} : { commits_ahead: commitsAhead }),
        row_count: 1,
      })),
    },
    selection: {
      summary: { mode: options.selected === null ? "full-suite-no-listing" : "selection" },
      changed_files: options.changed.map(({ path, tracked }) => ({
        path,
        tracked_by_coverage: tracked,
        hunks_by_sha: options.collect.map(({ sha }) => ({ sha, hunks: [{ start: 1, end: 1 }] })),
        tests_pulled_total: 0,
        tests_pulled_by_reason: {},
      })),
      selected_tests:
        options.selected === null
          ? null
          : options.selected.map(({ binary, test }) => ({
              binary_id: binary,
              test_name: test,
              kind: "affected",
              reasons: [],
            })),
    },
  };
}

const affectedTestTasks = ["basics", "macros", "app", "runner", "consumer"].map(
  (crate) => `${crate}:test`,
);

export async function writeBaselineContext(
  workspace: FixtureWorkspace,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  options: {
    cargo?: Partial<BaselineContext["cargo"]>;
    declared?: string[];
    tasks?: string[];
  } = {},
): Promise<void> {
  const names = contextVariables(
    [...environmentVariables, "CARGO_BUILD_WARNINGS", ...(options.declared ?? [])],
    env,
  );
  const listed = await workspace.taskRuntimeInputs(options.tasks ?? affectedTestTasks);
  const runtime = runtimeContext(
    contextRuntimeCommands(Object.values(listed).flat()),
    workspace.root,
    env,
  );
  if ("problem" in runtime) {
    throw new Error(runtime.problem);
  }
  writeContextRecord(workspaceRoot, {
    version: 2,
    cargo: {
      features: [],
      allFeatures: false,
      noDefaultFeatures: false,
      profile: null,
      target: null,
      ...options.cargo,
    },
    triple: contextTriple(workspaceRoot, env),
    env: environmentContext(names, env),
    runtime: runtime.runtime,
  });
}

/** Creates an isolated `CARGO_HOME` and filtered `PATH` hiding selected binaries while keeping other cargo tools. */
export class HiddenCargoAffected {
  readonly home = mkdtempSync(join(tmpdir(), "nx-rust-no-affected-"));

  constructor(readonly hidden: readonly string[] = ["cargo-affected"]) {
    const bin = join(this.home, "bin");
    mkdirSync(bin);
    const real = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "bin");
    for (const name of existsSync(real) ? readdirSync(real) : []) {
      if (!hidden.includes(name)) {
        symlinkSync(join(real, name), join(bin, name));
      }
    }
  }

  env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const path = (env.PATH ?? "")
      .split(delimiter)
      .filter(
        (folder) => folder !== "" && !this.hidden.some((name) => existsSync(join(folder, name))),
      );
    return {
      ...env,
      CARGO_HOME: this.home,
      PATH: [join(this.home, "bin"), ...path].join(delimiter),
    };
  }

  remove(): void {
    rmSync(this.home, { recursive: true, force: true });
  }
}
