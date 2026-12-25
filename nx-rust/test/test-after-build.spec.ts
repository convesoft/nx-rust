import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  Env,
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  holdCargo,
  lockfileCalls,
  runNx,
  taskCalls,
  testEnvironment,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Runs of a crate whose cargo test replaces the executable of its build, with
// a real cargo and real Nx runs: checks for the
// dependency of test on the crate's own build and the
// executor's guard for it. In binary-tests, app's dev-dependency turns on
// the feature that makes its executable print "extra", and its integration
// test runs CARGO_BIN_EXE_app and expects "extra", as plain cargo test
// passes it; cargo build writes an executable that prints "plain".

const executable = "rust/target/debug/app";

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

function restored(output: string, task: string): boolean {
  return new RegExp(`nx run ${task}\\s+${hit}`).test(output);
}

/** The cargo calls of tasks, in the order the wrapper logged them, as their arguments. */
function calls(workspace: FixtureWorkspace): string[] {
  return taskCalls(workspace).map((call) => withoutRunner(call.args.join(" ")));
}

/**
 * The cargo commands of a build group under workspace-build, which builds
 * the whole workspace, and of a test group of binary crates, which have no
 * doctest step.
 */
const buildCall = workspaceArgs("build").join(" ");
const testCalls = workspaceTestSteps([], false);

/** Runs Nx after forgetting the logged cargo calls. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args, env);
}

/** Runs cargo in the workspace's Cargo workspace, with nothing logged. */
function cargo(workspace: FixtureWorkspace, ...args: string[]): void {
  execFileSync("cargo", args, {
    cwd: join(workspace.root, "rust"),
    env: testEnvironment(),
    stdio: "pipe",
  });
}

/** What the executable at `path` prints. */
function prints(workspace: FixtureWorkspace, path = executable): string {
  return execFileSync(join(workspace.root, path), { encoding: "utf8" }).trim();
}

/** Whether `condition` holds within `ms` milliseconds, asked every 50 ms. */
async function within(ms: number, condition: () => boolean): Promise<boolean> {
  for (const start = Date.now(); Date.now() - start < ms;) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}

describe("a crate whose cargo test replaces the executable of its build", () => {
  // @mara verifies ADR-TEST-AFTER-BUILD
  it.each<[string, string[]]>([["", []]])(
    "runs its test only once its build has ended, so that Nx stores the executable of cargo build and the integration test runs its own%s",
    async (_case, flags) => {
      const workspace = FixtureWorkspace.create("binary-tests");
      // Plain cargo warms the build directory for both executables, as a
      // build directory restored in CI is, so that neither call compiles.
      cargo(workspace, "build", "-p", "app");
      cargo(workspace, "test", "-p", "app", "--no-run");
      const hold = holdCargo("build");
      try {
        const run = nx(
          workspace,
          ["run-many", "-t", "build", "test", "-p", "app", "--batch=false", ...flags],
          hold.env,
        );
        await hold.held();
        // While the cargo call of app:build waits, no cargo test starts. The
        // run schedules task by task (--batch=false): without the dependency,
        // Nx then starts app:test before the first poll of held(), while a run
        // that prefers batches holds app:test back either way, so that only
        // this run shows the order (nxr-7v04ge).
        const early = await within(400, () =>
          calls(workspace).some((call) => call.startsWith("test")),
        );
        hold.release();
        const { status, output } = await run;

        expect(early).toBe(false);
        expectStatus({ status, output }, 0);
        // Task by task, each build that app:test waits for, app's among them,
        // runs its own cargo call of the group's command, and all of them run
        // before cargo test.
        const log = calls(workspace);
        const builds = log.slice(0, -testCalls.length);
        expect(log.slice(builds.length)).toEqual(testCalls);
        expect(builds).not.toHaveLength(0);
        expect(builds).toEqual(builds.map(() => buildCall));
        expect(output).toMatch(/test runs_the_executable_that_cargo_test_built \.\.\. ok/);
        // Task by task, the artifact directory holds what cargo test wrote
        // last, as plain cargo build and then cargo test leave it; a test
        // run on its own puts back nothing.
        expect(prints(workspace)).toBe("extra");

        // The entry stored for app:build holds what cargo build writes. A run
        // that excludes task dependencies stores what no later run restores.
        if (flags.length > 0) {
          return;
        }
        rmSync(join(workspace.root, executable));
        const again = await nx(workspace, ["run", "app:build"]);
        expectStatus(again, 0);
        expect(restored(again.output, "app:build")).toBe(true);
        expect(calls(workspace)).toEqual([]);
        expect(lockfileCalls(workspace)).toHaveLength(1);
        const stored = readFileSync(join(workspace.root, executable));
        expect(prints(workspace)).toBe("plain");
        cargo(workspace, "build", "-p", "app");
        expect(readFileSync(join(workspace.root, executable)).equals(stored)).toBe(true);
      } finally {
        hold.release();
        hold.remove();
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "runs or restores its build before its test where a command names test alone, and a crate of another shape runs its test alone",
    async () => {
      const workspace = FixtureWorkspace.create("binary-tests");
      try {
        const first = await nx(workspace, ["run", "app:test"]);
        expectStatus(first, 0);
        // app's test waits for the build of every crate whose executables
        // its whole-workspace cargo test replaces, which share one command.
        expect(calls(workspace)).toEqual([buildCall, ...testCalls]);

        const second = await nx(workspace, ["run", "app:test"]);
        expectStatus(second, 0);
        expect(restored(second.output, "app:build")).toBe(true);
        expect(restored(second.output, "app:test")).toBe(true);
        expect(calls(workspace)).toEqual([]);
        expect(lockfileCalls(workspace)).toHaveLength(1);

        // showcase has a binary and an example only: its test waits for the
        // same builds, which Nx restores.
        const other = await nx(workspace, ["run", "showcase:test"]);
        expectStatus(other, 0);
        expect(restored(other.output, "app:build")).toBe(true);
        expect(calls(workspace)).toEqual(testCalls);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // A continuous task that keeps running until the command ends, like a
  // server that the tests talk to.
});

// Restoring executables after a test batch: a test
// batch puts back the executables of the command's builds when it ends, so
// that a cached task outside the plugin that depends on such a build and
// starts after the batch reads what the build stored (ADR-TEST-AFTER-BUILD,
// nxr-5hzxra).
describe("a test batch after the builds of its command", () => {
  // @mara verifies REQ-CACHE-OUTPUTS
  it(
    "puts back the build under ..config and restores the same executable on a cache hit",
    async () => {
      const workspace = FixtureWorkspace.create("binary-tests", {
        "rust/.cargo/config.toml": '[build]\ntarget-dir = "../..config/target"\n',
      });
      const file = "..config/target/debug/app";
      try {
        const run = await nx(workspace, ["run-many", "-t", "build", "test", "-p", "app"]);
        expectStatus(run, 0);
        expect(run.output).toContain("test runs_the_executable_that_cargo_test_built ... ok");
        expect(prints(workspace, file)).toBe("plain");

        rmSync(join(workspace.root, file));
        const again = await nx(workspace, ["run", "app:build"]);
        expectStatus(again, 0);
        expect(restored(again.output, "app:build")).toBe(true);
        expect(prints(workspace, file)).toBe("plain");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
