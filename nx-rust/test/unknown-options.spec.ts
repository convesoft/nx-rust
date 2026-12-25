import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Env,
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  inFixture,
  linesWith,
  packageSpec,
  runNx as runNxWithCache,
  sortedCalls,
  taskCalls,
  testEnvironment,
  withTargetDefaults,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Real Nx runs in the crate-shapes fixture, whose tasks
// run cargo through the logging wrapper of the harness, on their own and in a
// batch (`--batch`). That an ignored option splits no group of several crates
// is checked where groups are formed, in group-run.spec.ts, since the batch
// forms groups of one crate until nxr-8f9dz2.

const cargoExecutor = "@convesoft/nx-rust:cargo";

// The lines for the command line, on every target but run, whose lines
// run-arguments.spec.ts checks.

/** The line for an option that the executor does not know, typed on the command line. */
const fromCommandLine = (task: string, option: string) =>
  `${task}: ignoring option \`${option}\`, passed on the command line. Remove it, or check its spelling.`;

/** The line for a declared option that the target does not take, typed on the command line. */
const notTakenFromCommandLine = (task: string, option: string) =>
  `${task}: ignoring option \`${option}\`, which this target does not take, passed on the command line. Remove it.`;

/** The line for an option that the executor does not know, from the workspace's configuration. */
const fromConfiguration = (task: string, option: string, executor = "cargo") =>
  `${task}: ignoring option \`${option}\`, which the ${executor} executor does not know. It comes from the workspace's configuration: run \`nx show target ${task} --json\` and look under \`sourceMap\` for the file and entry. If it is a \`targetDefaults\` entry in nx.json, add a \`filter\` to it or add an empty entry keyed by "@convesoft/nx-rust:${executor}".`;

const rust = (args: string[]) => ({ cwd: "rust", args });

/**
 * `-p` and the package ID specification with which cargo commands other
 * than `cargo fmt` select `crate` of crate-shapes' workspace in the copy.
 */
const select = (workspace: FixtureWorkspace, crate: string): string[] => [
  "-p",
  packageSpec(workspace.root, "rust", crate),
];

/** The cargo calls of tasks, with the selecting runner's paths written as `withoutRunner` writes them. */
const calls = (workspace: FixtureWorkspace) =>
  taskCalls(workspace).map((call) => ({
    ...call,
    args: withoutRunner(call.args.join("\u0000")).split("\u0000"),
  }));

/** The build and the test steps of crate-shapes' crates under workspace-build. */
const buildCall = rust(workspaceArgs("build"));
const checkCall = rust(workspaceArgs("check"));
const testCalls = workspaceTestSteps().map((step) => rust(step.split(" ")));

/**
 * Runs Nx without its cache: the cached targets would be restored on a
 * second run of the same command, while these checks need each task to run
 * its cargo command. Only the first test also runs Nx with its cache.
 */
const runNx = (workspace: FixtureWorkspace, args: string[], env: Env = {}) =>
  runNxWithCache(workspace, args, { NX_SKIP_NX_CACHE: "true", ...env });

/** Replaces the content of a file in the workspace. */
function write(workspace: FixtureWorkspace, path: string, content: object | string): void {
  const file = join(workspace.root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

/** Sets `targetDefaults` in the workspace's `nx.json`. */
function setTargetDefaults(workspace: FixtureWorkspace, defaults: object): void {
  const file = join(workspace.root, "nx.json");
  writeFileSync(file, withTargetDefaults(defaults)(readFileSync(file, "utf8")));
}

/** The triple that the installed toolchain builds for by default. */
function hostTriple(): string {
  const { stdout } = spawnSync("rustc", ["-vV"], { env: testEnvironment(), encoding: "utf8" });
  const host = /^host: (.+)$/m.exec(stdout)?.[1];
  if (host === undefined) {
    throw new Error(`rustc -vV named no host triple:\n${stdout}`);
  }
  return host;
}

describe("an option that the executor does not know", () => {
  // @mara verifies REQ-UNKNOWN-OPTIONS
  it.each<[string, object]>([
    [
      "a filter that excludes the crates",
      { test: [{ filter: { executor: "nx:run-commands" }, options: { passWithNoTests: true } }] },
    ],
  ])(
    "reaches no Rust task once %s narrows the entry",
    (_case, defaults) =>
      inFixture("crate-shapes", { "nx.json": withTargetDefaults(defaults) }, async (workspace) => {
        const result = await runNx(workspace, ["run", "core-lib:test", "--coverage"]);

        expectStatus(result, 0);
        expect(linesWith(result.output, "ignoring")).toEqual([
          fromCommandLine("core-lib:test", "coverage"),
        ]);
      }),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-UNKNOWN-OPTIONS
  it(
    "names the workspace's configuration for an option from every source but the command line",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const projectJson = "rust/crates/core/project.json";
        const configured = fromConfiguration("core-lib:check", "passWithNoTests");
        const checkDefaults = { check: { options: { passWithNoTests: true } } };
        const cases: [string, () => void, string[]][] = [
          [
            "an entry keyed by the executor",
            () =>
              setTargetDefaults(workspace, {
                [cargoExecutor]: { options: { passWithNoTests: true } },
              }),
            ["run", "core-lib:check"],
          ],
          [
            "a project.json beside an entry that a filter keeps from the crates",
            () => {
              write(workspace, projectJson, {
                targets: { check: { options: { passWithNoTests: false } } },
              });
              setTargetDefaults(workspace, {
                check: [
                  { filter: { executor: "nx:run-commands" }, options: { passWithNoTests: true } },
                ],
              });
            },
            ["run", "core-lib:check"],
          ],
          [
            "the entry's configuration under -c ci, while the project.json sets the option",
            () =>
              setTargetDefaults(workspace, {
                ...checkDefaults,
                check: { configurations: { ci: { passWithNoTests: true } } },
              }),
            ["run", "core-lib:check", "-c", "ci"],
          ],
        ];
        for (const [source, arrange, args] of cases) {
          arrange();
          const result = await runNx(workspace, args);

          expectStatus(result, 0, source);
          expect({ source, lines: linesWith(result.output, "ignoring") }).toEqual({
            source,
            lines: [configured],
          });
        }
      }),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-UNKNOWN-OPTIONS
  it(
    "names the workspace's configuration on each run task for an entry keyed run",
    () =>
      inFixture(
        "crate-shapes",
        { "nx.json": withTargetDefaults({ run: { options: { watch: true } } }) },
        async (workspace) => {
          const result = await runNx(workspace, ["run-many", "-t", "run"]);

          expectStatus(result, 0);
          expect(linesWith(result.output, "ignoring").sort()).toEqual([
            fromConfiguration("cli:run", "watch", "run"),
            fromConfiguration("server:run", "watch", "run"),
          ]);
          expect(sortedCalls(taskCalls(workspace))).toEqual([
            rust(["run", ...select(workspace, "cli")]),
            rust(["run", ...select(workspace, "server")]),
          ]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

describe("an option passed on the command line", () => {
  // test depends on build, as each case's dependsOn entry says.

  // The words of the command line reach the executor through the record of
  // the plugin's hook, which runs in another process in each of these modes,
  // and the executor reads every shape of argument from that record in the
  // same way. So each shape runs in one mode, and --coverage in every mode.

  it(
    "is said to be in nx affected",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const git = (...args: string[]) =>
          spawnSync(
            "git",
            [
              "-c",
              "user.name=nx-rust",
              "-c",
              "user.email=test@example.invalid",
              "-c",
              "commit.gpgsign=false",
              ...args,
            ],
            { cwd: workspace.root, encoding: "utf8" },
          );
        write(workspace, ".gitignore", "node_modules/\n.nx/\ntarget/\n");
        expectStatus(git("init", "--quiet"), 0);
        expectStatus(git("add", "--all"), 0);
        expectStatus(git("commit", "--quiet", "--message", "The fixture"), 0);
        write(workspace, "rust/crates/internal/src/lib.rs", "pub fn changed() {}\n");

        const result = await runNx(workspace, [
          "affected",
          "-t",
          "check",
          "--base=HEAD",
          "--coverage",
        ]);

        expectStatus(result, 0);
        expect(linesWith(result.output, "ignoring")).toEqual([
          fromCommandLine("internal:check", "coverage"),
        ]);
        expect(taskCalls(workspace)).toEqual([checkCall]);
      }),
    HARNESS_TIMEOUT,
  );
});

describe("an option that the target does not take", () => {
  it(
    "is left out of the command with a line that says so",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const triple = await runNx(workspace, [
          "run",
          "core-lib:test",
          `--targetTriple=${hostTriple()}`,
        ]);
        const allTargets = await runNx(workspace, ["run", "core-lib:build", "--allTargets"]);

        expectStatus(triple, 0);
        expect(linesWith(triple.output, "ignoring")).toEqual([
          notTakenFromCommandLine("core-lib:test", "targetTriple"),
        ]);
        expectStatus(allTargets, 0);
        expect(linesWith(allTargets.output, "ignoring")).toEqual([
          notTakenFromCommandLine("core-lib:build", "allTargets"),
        ]);
        expect(calls(workspace)).toEqual([...testCalls, buildCall]);
      }),
    HARNESS_TIMEOUT,
  );
});
