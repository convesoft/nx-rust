import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  type CargoCall,
  type Env,
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  inFixture,
  linesWith,
  runNx,
  sortedCalls,
  taskCalls,
  testEnvironment,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Tests for a member whose package name
// another package of the resolve shares: in shared-names, `good` depends on
// third_party/good, a path package named `good` with another version, and
// `kit`, in the folder crates/toolkit, gets a dependency on a registry
// package `kit` of its own version where a test needs one. Plain cargo
// cannot select either member by its name, nor `kit` by `kit@0.1.0`.

const rust = (args: string[]): CargoCall => ({ cwd: "rust", args });

/** Runs plain cargo in the workspace root of the copy, without the wrapper. */
function plainCargo(workspace: FixtureWorkspace, args: string[], env: Env = {}) {
  return spawnSync("cargo", args, {
    cwd: join(workspace.root, "rust"),
    env: testEnvironment(env),
    encoding: "utf8",
  });
}

/** The arguments of the logged calls whose subcommand is `subcommand`, with absolute paths. */
function absoluteCalls(workspace: FixtureWorkspace, subcommand: string): string[][] {
  return workspace.cargo
    .calls()
    .filter((call) => call.args[0] === subcommand)
    .map((call) => call.args);
}

/** The commands of a crate's targets, selecting it by `spec` and, in `cargo fmt`, by `name`. */
function crateCommands(spec: string, name: string, targets: string[]): CargoCall[] {
  // Under workspace-build, the commands that compile select the whole
  // workspace; bench and run select the crate by its specification.
  const commands: Record<string, string[][]> = {
    build: [workspaceArgs("build")],
    check: [workspaceArgs("check")],
    lint: [workspaceArgs("clippy")],
    test: workspaceTestSteps().map((step) => step.split(" ")),
    bench: [["bench", "-p", spec]],
    run: [["run", "-p", spec]],
    "fmt-check": [["fmt", "--check", "-p", name]],
  };
  return sortedCalls(targets.flatMap((target) => commands[target].map(rust)));
}

/** The logged calls with the selecting runner's paths written as `withoutRunner` writes them. */
function normalizedCalls(workspace: FixtureWorkspace): CargoCall[] {
  return sortedCalls(
    taskCalls(workspace).map((call) => ({
      ...call,
      args: withoutRunner(call.args.join("\u0000")).split("\u0000"),
    })),
  );
}

describe("a crate whose package name another package of the resolve shares", () => {
  it(
    "runs every target where a path dependency outside the workspace has the name, selecting the crate by its package ID specification",
    () =>
      inFixture("shared-names", undefined, async (workspace) => {
        // Plain cargo cannot tell which `good` the name means.
        const plain = plainCargo(workspace, ["check", "--offline", "-p", "good"]);
        expectStatus(plain, "nonzero");
        expect(plain.stderr).toContain("specification `good` is ambiguous");

        const targets = ["build", "check", "lint", "test", "bench", "run", "fmt-check"];
        const result = await runNx(workspace, ["run-many", "-t", ...targets, "-p", "good"]);

        expectStatus(result, 0);
        // What the binary and the bench printed: the versions of both crates.
        expect(linesWith(result.output, "(1, 2)")).toHaveLength(2);
        expect(normalizedCalls(workspace)).toEqual(
          crateCommands("path+file://{workspaceRoot}/rust/crates/good#0.1.0", "good", targets),
        );
        // The specification names the crate's folder by its absolute path.
        expect(absoluteCalls(workspace, "run")).toEqual([
          ["run", "-p", `path+file://${workspace.root}/rust/crates/good#0.1.0`],
        ]);
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "gives two checkouts in different folders the same task hashes, although their commands name different folders",
    async () => {
      const first = FixtureWorkspace.create("shared-names");
      const second = FixtureWorkspace.create("shared-names");
      try {
        expect(first.root).not.toBe(second.root);
        const targets = ["build", "check", "lint", "test", "fmt-check"];
        for (const workspace of [first, second]) {
          // run selects the crate by its specification, which names its folder.
          const run = await runNx(workspace, ["run-many", "-t", ...targets, "run", "-p", "good"]);
          expectStatus(run, 0);
        }
        expect([first, second].map((workspace) => absoluteCalls(workspace, "run"))).toEqual([
          [["run", "-p", `path+file://${first.root}/rust/crates/good#0.1.0`]],
          [["run", "-p", `path+file://${second.root}/rust/crates/good#0.1.0`]],
        ]);

        const tasks = targets.map((target) => `good:${target}`);
        const [one, two] = [await first.hashTasks(tasks), await second.hashTasks(tasks)];
        for (const task of tasks) {
          expect({ task, hash: one[task].value }).toEqual({ task, hash: two[task].value });
        }
      } finally {
        first.remove();
        second.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});
