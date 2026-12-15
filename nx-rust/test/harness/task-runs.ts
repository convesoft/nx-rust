import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CargoCall } from "./cargo-wrapper";
import { testEnvironment } from "./environment";
import type { FileChanges, FixtureName } from "./fixtures";
import { FixtureWorkspace, withoutColours } from "./workspace";

export type Env = Record<string, string | undefined>;

/** Runs Nx with static output and colours stripped; `--output-style=static` precedes `args` in case `args` contains `--`. */
export async function runNx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  const { status, output } = await workspace.nx(["--output-style=static", ...args], env);
  return { status, output: withoutColours(output) };
}

export function taskCalls(workspace: FixtureWorkspace): CargoCall[] {
  return workspace
    .cargoCalls()
    .filter(
      (call) =>
        call.args[0] !== "metadata" &&
        !(call.args[0] === "nextest" && call.args[1] === "--version") &&
        !isLockfileCall(call),
    );
}

export function lockfileCalls(workspace: FixtureWorkspace): CargoCall[] {
  return workspace.cargoCalls().filter(isLockfileCall);
}

function isLockfileCall(call: CargoCall): boolean {
  return call.args[0] === "update" && call.args[1] === "--workspace";
}

export function packageSpec(root: string, folder: string, pkg: string): string {
  const report = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
    cwd: join(root, folder),
    env: testEnvironment(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (report.status !== 0) {
    throw new Error(`cargo metadata failed in ${folder}:\n${report.stderr}`);
  }
  const packages = (
    JSON.parse(report.stdout) as {
      packages: { name: string; version: string; manifest_path: string }[];
    }
  ).packages;
  const member = packages.find((candidate) => candidate.name === pkg);
  if (member === undefined) {
    throw new Error(`The workspace in ${folder} has no member named ${pkg}.`);
  }
  const memberFolder = dirname(member.manifest_path);
  const name = basename(memberFolder) === pkg ? "" : `${pkg}@`;
  const spec = `path+${pathToFileURL(memberFolder).href}#${name}${member.version}`;
  return spec.split(root).join("{workspaceRoot}");
}

export function sortedCalls(calls: CargoCall[]): CargoCall[] {
  return [...calls].sort((a, b) =>
    `${a.cwd} ${a.args.join(" ")}`.localeCompare(`${b.cwd} ${b.args.join(" ")}`),
  );
}

export async function inFixture(
  fixture: FixtureName,
  files: FileChanges | undefined,
  test: (workspace: FixtureWorkspace) => Promise<void>,
): Promise<void> {
  const workspace = FixtureWorkspace.create(fixture, files);
  try {
    await test(workspace);
  } finally {
    workspace.remove();
  }
}

export function withTargetDefaults(defaults: object): (nxJson: string) => string {
  return (nxJson) => JSON.stringify({ ...JSON.parse(nxJson), targetDefaults: defaults });
}

export function linesWith(output: string, text: string): string[] {
  return output.split("\n").filter((line) => line.includes(text));
}

export function expectStatus(
  result: { status: number | null; output: string } | SpawnSyncReturns<string | Buffer>,
  status: number | "nonzero",
  label?: string,
): void {
  if (status === "nonzero" ? result.status === 0 : result.status !== status) {
    const output = "stdout" in result ? `${result.stdout}${result.stderr}` : result.output;
    throw new Error(
      `${label === undefined ? "The command" : label} ended with status ${result.status}, not ${status}. Its output:\n${output}`,
    );
  }
}

/** Extracts output under the last `> nx run <task>` header (batches print an empty header first, then the output header). */
export function taskOutput(output: string, task: string): string {
  const header = new RegExp(
    String.raw`> nx run ${task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\s|$)`,
    "g",
  );
  const starts = [...output.matchAll(header)].map((match) => match.index ?? 0);
  if (starts.length === 0) return "";
  const start = starts[starts.length - 1];
  const next = output.indexOf("> nx run ", start + 1);
  return output.slice(start, next < 0 ? undefined : next);
}

export const runnerConfig = "target.HOST.runner=[RUNNER]";

export function withoutRunner(text: string): string {
  return text.replace(/target\.[A-Za-z0-9_.-]+\.runner=\[[^\]]*\]/g, runnerConfig);
}

export function workspaceTestSteps(tail: readonly string[] = [], doctests = true): string[] {
  return [
    ["test", "--workspace", "--no-run", ...tail].join(" "),
    [
      "test",
      "--workspace",
      "--tests",
      "--no-fail-fast",
      "--message-format=json-render-diagnostics",
      ...tail,
      "--config",
      runnerConfig,
    ].join(" "),
    ...(doctests ? [["test", "--workspace", "--doc", "--no-fail-fast", ...tail].join(" ")] : []),
  ];
}

export function workspaceArgs(
  subcommand: "build" | "check" | "clippy",
  tail: readonly string[] = [],
  allTargets = subcommand !== "build",
  artifact = "{workspaceRoot}/rust/target",
  build = artifact,
): string[] {
  const args = [
    subcommand,
    ...(allTargets ? ["--all-targets"] : []),
    "--keep-going",
    "--message-format=json",
    "--workspace",
    ...tail,
  ];
  return subcommand === "build" ? stagedArgs(args, artifact, build) : args;
}

export function stagedArgs(
  args: readonly string[],
  artifact = "{workspaceRoot}/rust/target",
  build = artifact,
): string[] {
  return [
    ...args,
    "--target-dir",
    `${artifact}/.nx-rust-stage/{stage}`,
    "--config",
    `build.build-dir="${build}"`,
  ];
}
