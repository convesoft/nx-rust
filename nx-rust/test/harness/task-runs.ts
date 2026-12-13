import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CargoCall } from "./cargo-wrapper";
import { testEnvironment } from "./environment";
import type { FileChanges, FixtureName } from "./fixtures";
import { FixtureWorkspace, withoutColours } from "./workspace";

/** Environment variables for a command; `undefined` removes one. */
export type Env = Record<string, string | undefined>;

/**
 * Runs Nx in the workspace with static output, its colours removed. The
 * output style comes first, so that it stays an option of Nx also when
 * `args` holds `--`.
 */
export async function runNx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  const { status, output } = await workspace.nx(["--output-style=static", ...args], env);
  return { status, output: withoutColours(output) };
}

/**
 * The cargo calls of tasks other than the lockfile task: every logged call
 * but graph creation's `cargo metadata`, the `cargo nextest --version` that
 * the key of a `test` under the nextest runner asks, and the lockfile task's
 * `cargo update --workspace`, which {@link lockfileCalls} returns.
 */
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

/** The cargo calls of lockfile tasks, `cargo update --workspace`, in the order they ran. */
export function lockfileCalls(workspace: FixtureWorkspace): CargoCall[] {
  return workspace.cargoCalls().filter(isLockfileCall);
}

function isLockfileCall(call: CargoCall): boolean {
  return call.args[0] === "update" && call.args[1] === "--workspace";
}

/**
 * The package ID specification with which the plugin's cargo commands, all
 * but `cargo fmt`, select the member `pkg` of the Cargo workspace in the
 * folder `folder` of the repository at `root`, as the
 * cargo wrapper's `calls(root)` shows it: in the form that `cargo pkgid`
 * prints, `path+file://<the member's folder>#<version>`, with `<pkg>@` before
 * the version where the folder's name is not the package name, and with
 * `{workspaceRoot}` in place of `root`, such as
 * `path+file://{workspaceRoot}/rust/crates/core#core-lib@0.1.0`. The member's
 * folder and version come from the workspace's `cargo metadata --no-deps`
 * report, which the test's cargo writes without the wrapper.
 */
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

/** Calls in a stable order, for runs whose tasks run in parallel. */
export function sortedCalls(calls: CargoCall[]): CargoCall[] {
  return [...calls].sort((a, b) =>
    `${a.cwd} ${a.args.join(" ")}`.localeCompare(`${b.cwd} ${b.args.join(" ")}`),
  );
}

/** Creates a fixture workspace, hands it to `test` and removes it afterwards. */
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

/** Sets `targetDefaults` in a fixture copy's `nx.json`. */
export function withTargetDefaults(defaults: object): (nxJson: string) => string {
  return (nxJson) => JSON.stringify({ ...JSON.parse(nxJson), targetDefaults: defaults });
}

/** The lines of `output` that contain `text`. */
export function linesWith(output: string, text: string): string[] {
  return output.split("\n").filter((line) => line.includes(text));
}

/**
 * Fails the test where a command did not end with `status`, with an error
 * whose message holds the command's whole output, which Jest prints. An
 * assertion that compares `{ status, output }` with `output:
 * expect.any(String)` would print `Any<String>` in its place.
 *
 * @param label Names the command in the message, such as the run of a loop.
 */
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

/**
 * What Nx printed for `task`: from its last `> nx run <task>` header to the
 * next header or the end. The last one, because Nx prints the header of the
 * task that `nx run` names a first time, without output, when a batch that
 * holds it starts, and again with the task's output once the batch reports it.
 */
export function taskOutput(output: string, task: string): string {
  const header = new RegExp(
    String.raw`> nx run ${task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\s|$)`,
    "g",
  );
  const starts = [...output.matchAll(header)].map((match) => match.index ?? 0);
  if (starts.length === 0) {
    return "";
  }
  const start = starts[starts.length - 1];
  const next = output.indexOf("> nx run ", start + 1);
  return output.slice(start, next < 0 ? undefined : next);
}

/** How {@link withoutRunner} writes the selecting runner's `--config` value. */
export const runnerConfig = "target.HOST.runner=[RUNNER]";

/**
 * `text` with the `--config` value that passes cargo the selecting runner written as {@link runnerConfig}: the host's triple and the
 * absolute paths of Node and the runner differ between machines.
 */
export function withoutRunner(text: string): string {
  return text.replace(/target\.[A-Za-z0-9_.-]+\.runner=\[[^\]]*\]/g, runnerConfig);
}

/**
 * The commands of a `test` group under `workspace-build`, as {@link withoutRunner}
 * writes them: the build, the test binaries through the selecting runner and,
 * where a crate of the group has a library, the doctests, each with `tail`,
 * the feature, profile and `--locked` flags.
 */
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

/**
 * The arguments of a `build`, `check` or `clippy` group under
 * `workspace-build`, which selects the whole workspace,
 * with `tail`, the feature, profile, triple and `--locked` flags. A `build`
 * of the whole workspace builds in a stage of its own ({@link stagedArgs}), in the artifact directory `artifact` and
 * with the build directory `build`, each with `{workspaceRoot}` for the root.
 */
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

/**
 * `args` of a staged command, as the cargo wrapper's `calls` gives them with
 * the workspace root: with `--target-dir` naming the stage in the artifact
 * directory and `build.build-dir` the build directory, which is the
 * artifact directory where nothing sets it.
 *
 * @param artifact The artifact directory, with `{workspaceRoot}` for the root.
 */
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
