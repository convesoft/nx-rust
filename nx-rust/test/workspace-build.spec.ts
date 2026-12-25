import type { ExecutorContext, ProjectConfiguration } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredOptionsOf } from "../src/executors/declared-options";
import { type GroupMember, type LiveOutput, runGroup } from "../src/executors/group-run";
import { formGroups, planGroups } from "../src/executors/groups";
import * as runnerScriptModule from "../src/executors/runner-script";
import {
  groupInvocations,
  type PluginExecutor,
  type PreparedTask,
  prepareTask,
} from "../src/executors/task";
import { cargoExecutor } from "../src/graph/targets";
import {
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  packageSpec,
  pluginPackage,
  runNx,
  taskCalls,
  taskOutput,
  testEnvironment,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Run `test`, `check` and `lint` under
// workspace-build, with a real cargo in copies
// of the workspace-tests fixture: groups that select the whole workspace,
// formed and run as the batch forms and runs them with sharing on
// (groupsShareCommands, which stays off until the questions of nxr-8f9dz2 are
// decided). The selecting runner is the compiled plugin's.

const executor: PluginExecutor = {
  name: cargoExecutor,
  shortName: "cargo",
  declared: declaredOptionsOf(cargoExecutor),
  serves: (target) =>
    target !== "build" && target !== "doc" && target !== "run" && target !== "lockfile",
};

interface Prepared extends PreparedTask {
  context: ExecutorContext;
}

/** Prepares the tasks of `target` of `crates` as the batch does. */
async function prepare(
  workspace: FixtureWorkspace,
  target: string,
  crates: readonly string[],
  env: NodeJS.ProcessEnv,
  projects?: Record<string, ProjectConfiguration>,
): Promise<Prepared[]> {
  const configurations: Record<string, ProjectConfiguration> =
    projects ?? (await workspace.graph()).projects;
  return crates.map((crate) => {
    const context: ExecutorContext = {
      root: workspace.root,
      cwd: workspace.root,
      isVerbose: false,
      projectName: crate,
      targetName: target,
      target: configurations[crate].targets?.[target],
      projectsConfigurations: { version: 2, projects: configurations },
      nxJsonConfiguration: {},
      projectGraph: {
        nodes: Object.fromEntries(
          Object.entries(configurations).map(([name, data]) => [name, { name, type: "lib", data }]),
        ),
        dependencies: {},
      },
      taskGraph: { tasks: {}, dependencies: {}, continuousDependencies: {}, roots: [] },
    };
    const options = { ...configurations[crate].targets?.[target]?.options };
    const { records: _records, ...prepared } = prepareTask(executor, options, context, {
      ...env,
      NX_SKIP_NX_CACHE: "true",
    });
    return { ...prepared, context };
  });
}

/**
 * Forms and plans the tasks' groups with sharing on, expects one group that
 * selects the whole workspace, and runs it.
 */
async function runWorkspaceGroup(
  workspace: FixtureWorkspace,
  tasks: readonly Prepared[],
  live: LiveOutput = "none",
): Promise<Record<string, { success: boolean; output: string }>> {
  const planned = planGroups(formGroups(tasks, true), true);
  expect(planned.map((group) => group.selection.kind)).toEqual(["workspace"]);
  const [{ tasks: group, selection }] = planned;
  const invocations = groupInvocations(group, workspace.root, selection);
  const members: GroupMember[] = group.map((task, index) => {
    const invocation = invocations[index];
    if (typeof invocation === "string") {
      throw new Error(invocation);
    }
    return { prepared: task, invocation, context: (task as Prepared).context };
  });
  const results = await runGroup(members, false, live);
  return Object.fromEntries(group.map((task, index) => [task.crate as string, results[index]]));
}

/** The cargo calls of the group, with the runner's command and the host replaced. */
function calls(workspace: FixtureWorkspace): string[] {
  return workspace
    .cargoCalls()
    .filter((call) => call.args[0] !== "metadata")
    .map((call) =>
      call.args
        .join(" ")
        .replace(/target\.[A-Za-z0-9_.-]+\.runner=\[[^\]]*\]/, "target.HOST.runner=[RUNNER]"),
    );
}

function passed(results: Record<string, { success: boolean }>): string[] {
  return Object.entries(results)
    .filter(([, result]) => result.success)
    .map(([crate]) => crate)
    .sort();
}

let seams: string;

beforeAll(() => {
  // The batch starts the compiled plugin's runner; the source has none.
  jest
    .spyOn(runnerScriptModule, "runnerCommand")
    .mockReturnValue([
      process.execPath,
      join(pluginPackage(), "src", "executors", "test-runner.js"),
    ]);
  seams = mkdtempSync(join(tmpdir(), "nx-rust-runner-seams-"));
});

afterAll(() => {
  rmSync(seams, { recursive: true, force: true });
});

describe("test under workspace-build", () => {
  // @mara verifies REQ-TEST-RUNNER
  // @mara verifies REQ-DOCTESTS
  // @mara verifies ADR-TEST-SELECTING-RUNNER
  it(
    "runs the build, the group's test binaries through the selecting runner and every doctest, in three cargo commands, and each task shows only its own crate",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests");
      try {
        const env = workspace.cargo.environment(testEnvironment({ NX_RUST_FIXTURE_FAIL: "1" }));
        const tasks = await prepare(workspace, "test", ["a", "b"], env);
        workspace.cargo.clear();
        const results = await runWorkspaceGroup(workspace, tasks);
        expect(passed(results)).toEqual(["a", "b"]);
        expect(calls(workspace)).toEqual([
          "test --workspace --no-run",
          "test --workspace --tests --no-fail-fast --message-format=json-render-diagnostics --config target.HOST.runner=[RUNNER]",
          "test --workspace --doc --no-fail-fast",
        ]);
        // No unit or integration test of c ran: the runner skipped them, and
        // the run ended long before c's integration test would have.
        const rust = join(workspace.root, "rust");
        expect(existsSync(join(rust, "c-unit-test-ran"))).toBe(false);
        expect(existsSync(join(rust, "c-integration-test-ran"))).toBe(false);
        const { a, b } = results;
        expect(a.output).toMatch(/a_unit_test \.\.\. ok/);
        expect(a.output).toMatch(/a_integration_test \.\.\. ok/);
        expect(a.output).toMatch(/Doc-tests a/);
        expect(b.output).toMatch(/b_unit_test \.\.\. ok/);
        expect(b.output).toMatch(/b_integration_test \.\.\. ok/);
        expect(b.output).toMatch(/Doc-tests b/);
        for (const [result, other] of [
          [a, "b"],
          [b, "a"],
        ] as const) {
          expect(result.output).not.toMatch(
            new RegExp(`${other}_unit_test|${other}_integration_test|Doc-tests ${other}\\b`),
          );
          expect(result.output).not.toMatch(/Doc-tests (c|d|shared|h)\b|Running .*[/(]c-/);
          // c's doctest ran and failed, which fails no task and warns in each.
          expect(result.output).toMatch(/warning: the doctests of `c` failed/);
          expect(result.output).not.toMatch(/c's doctest fails/);
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails every task of the group where a crate does not compile in the build step, also outside the selection, and names that crate",
    async () => {
      const brokenExample: FileChanges = {
        "rust/crates/a/examples/demo.rs": "fn main() {\n    not_defined_anywhere();\n}\n",
      };
      const brokenOutside: FileChanges = {
        "rust/crates/c/tests/it.rs": "#[test]\nfn broken() {\n    not_defined_anywhere();\n}\n",
      };
      for (const [files, crate, outside] of [
        [brokenExample, "a", false],
        [brokenOutside, "c", true],
      ] as const) {
        const workspace = FixtureWorkspace.create("workspace-tests", files);
        try {
          const env = workspace.cargo.environment(testEnvironment());
          const results = await runWorkspaceGroup(
            workspace,
            await prepare(workspace, "test", ["a", "b"], env),
          );
          expect(passed(results)).toEqual([]);
          for (const name of ["a", "b"]) {
            expect(results[name].output).toContain(
              `${name}:test: the tests of ${name} were not run: cargo test --no-run stopped before running any test, because \`${crate}\``,
            );
            expect(
              results[name].output.includes("which is outside the selection of this run"),
            ).toBe(outside);
          }
          // The build step failed for every task, so no later step ran.
          expect(calls(workspace)).toEqual(["test --workspace --no-run"]);
        } finally {
          workspace.remove();
        }
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails only the task of a crate whose test fails, and leaves out the doctest step where no crate of the group has a library",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        "rust/crates/c/src/lib.rs":
          'pub fn c() -> u32 {\n    3\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn c_unit_test() {\n        assert_eq!(super::c(), 4, "c\'s unit test fails");\n    }\n}\n',
        "rust/crates/c/tests/it.rs": "#[test]\nfn c_integration_test() {}\n",
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const failing = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, "test", ["a", "c"], env),
        );
        expect(passed(failing)).toEqual(["a"]);
        expect(failing.c.output).toMatch(/c's unit test fails/);
        expect(failing.c.output).toMatch(
          /exited with status 101, as a test binary does where a test failed/,
        );
        expect(failing.a.output).not.toMatch(/c's unit test fails/);
        // tool has a binary only: its group has no doctest step.
        workspace.cargo.clear();
        const binary = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, "test", ["tool"], env),
        );
        expect(passed(binary)).toEqual(["tool"]);
        expect(binary.tool.output).toMatch(/tool_unit_test \.\.\. ok/);
        expect(calls(workspace)).toEqual([
          "test --workspace --no-run",
          "test --workspace --tests --no-fail-fast --message-format=json-render-diagnostics --config target.HOST.runner=[RUNNER]",
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "builds the whole workspace for a group left with one task, so that its crate gets the features that another member turns on",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        "rust/crates/a/tests/it.rs":
          '#[test]\nfn a_integration_test() {\n    assert!(!shared::x_on(), "x is on in shared");\n}\n',
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        workspace.cargo.clear();
        const results = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, "test", ["a"], env),
        );
        expect(passed(results)).toEqual([]);
        expect(results.a.output).toMatch(/x is on in shared/);
        expect(calls(workspace)[0]).toBe("test --workspace --no-run");
        expect(calls(workspace).join("\n")).not.toMatch(/ -p /);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("check and lint under workspace-build", () => {
  it(
    "warn about a crate outside the selection that does not compile and that no selected crate needs, and fail no task",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        "rust/crates/c/src/lib.rs": "pub fn c() -> u32 {\n    not_defined_anywhere\n}\n",
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        workspace.cargo.clear();
        const results = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, "check", ["a", "b"], env),
        );
        expect(passed(results)).toEqual(["a", "b"]);
        expect(calls(workspace)).toEqual([
          "check --all-targets --keep-going --message-format=json --workspace",
        ]);
        for (const crate of ["a", "b"]) {
          expect(results[crate].output).toMatch(/cargo reported `c` as failed/);
          expect(results[crate].output).toMatch(/`c` is outside the selection of this run/);
          // c's error explains the warning; another crate's lines do not show.
          expect(results[crate].output).toMatch(/not_defined_anywhere/);
          expect(results[crate].output).not.toMatch(/Checking (d|h|tool) v0\.1\.0/);
        }
        expect(results.a.output).toMatch(/Checking a v0\.1\.0/);
        expect(results.a.output).not.toMatch(/Checking b v0\.1\.0/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("test under workspace-build through Nx", () => {
  it(
    "runs the tests of a and b without --batch as one group of three cargo commands, skipping c's tests, and a second run restores both",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests");
      try {
        const env = { NX_RUST_FIXTURE_FAIL: "1" };
        const run = await runNx(workspace, ["run-many", "-t", "test", "-p", "a", "b"], env);
        expect({ status: run.status, output: run.status === 0 ? "" : run.output }).toEqual({
          status: 0,
          output: "",
        });
        // The task calls, without the lockfile task's.
        expect(taskCalls(workspace).map((call) => withoutRunner(call.args.join(" ")))).toEqual(
          workspaceTestSteps(),
        );
        const rust = join(workspace.root, "rust");
        expect(existsSync(join(rust, "c-unit-test-ran"))).toBe(false);
        expect(existsSync(join(rust, "c-integration-test-ran"))).toBe(false);
        for (const [task, own, other] of [
          ["a:test", "a", "b"],
          ["b:test", "b", "a"],
        ]) {
          const block = taskOutput(run.output, task);
          expect(block).toMatch(new RegExp(`${own}_unit_test \\.\\.\\. ok`));
          expect(block).not.toMatch(new RegExp(`${other}_unit_test|Doc-tests ${other}\\b`));
          expect(block).toMatch(/warning: the doctests of `c` failed/);
        }
        workspace.cargo.clear();
        const again = await runNx(workspace, ["run-many", "-t", "test", "-p", "a", "b"], env);
        expectStatus(again, 0);
        expect(taskCalls(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("feature sets under workspace-build", () => {
  // @mara verifies REQ-STABLE-FEATURES
  // @mara verifies ADR-WORKSPACE-FEATURES
  it(
    "give every compiling target the configuration for all features, which shares one command, while a crate whose own options name crate/feature forms a group of one crate",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        "rust/crates/b/Cargo.toml": (manifest) =>
          `${manifest ?? ""}\n[package.metadata.nx.targets.check.options]\nfeatures = ["shared/x"]\n`,
      });
      try {
        // The configuration of every target that compiles, and of no other.
        const { projects } = await workspace.graph();
        for (const target of ["build", "check", "lint", "test"]) {
          expect({ target, configurations: projects.a.targets?.[target]?.configurations }).toEqual({
            target,
            configurations: { "all-features": { allFeatures: true } },
          });
        }
        expect(projects.rust.targets?.doc?.configurations).toEqual({
          "all-features": { allFeatures: true },
        });
        for (const target of ["fmt-check", "fmt"]) {
          expect({
            target,
            configurations: projects.a.targets?.[target]?.configurations ?? {},
          }).toEqual({ target, configurations: {} });
        }

        // Under workspace-build, --all-features acts on every member, so the
        // tasks of both crates share one command.
        const all = await runNx(workspace, [
          "run-many",
          "-t",
          "check",
          "-p",
          "a",
          "c",
          "-c",
          "all-features",
        ]);
        expect({ status: all.status, output: all.status === 0 ? "" : all.output }).toEqual({
          status: 0,
          output: "",
        });
        expect(taskCalls(workspace).map((call) => call.args)).toEqual([
          workspaceArgs("check", ["--all-features"]),
        ]);

        // b's own feature set makes a group of one crate, which selects only
        // b and names the feature of the crate it depends on, after the group
        // that builds the whole workspace.
        workspace.cargo.clear();
        const own = await runNx(workspace, ["run-many", "-t", "check", "-p", "a", "b"]);
        expect({ status: own.status, output: own.status === 0 ? "" : own.output }).toEqual({
          status: 0,
          output: "",
        });
        expect(taskCalls(workspace).map((call) => call.args)).toEqual([
          workspaceArgs("check"),
          [
            "check",
            "--all-targets",
            "-p",
            packageSpec(workspace.root, "rust", "b"),
            "--features",
            "shared/x",
          ],
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

/** The host's triple, as rustc names it. */
function host(): string {
  const run = spawnSync("rustc", ["-vV"], { env: testEnvironment(), encoding: "utf8" });
  const triple = /^host: (\S+)$/m.exec(run.stdout)?.[1];
  if (triple === undefined) {
    throw new Error(`rustc -vV names no host:\n${run.stdout}${run.stderr}`);
  }
  return triple;
}

/** A triple other than the host's that rustup has installed, as caching-runs.spec.ts uses it. */
const otherTriple = "x86_64-unknown-linux-musl";
function otherTripleInstalled(): boolean {
  const { stdout } = spawnSync("rustup", ["target", "list", "--installed"], {
    env: testEnvironment(),
    encoding: "utf8",
  });
  return host() === "x86_64-unknown-linux-gnu" && (stdout ?? "").split("\n").includes(otherTriple);
}

describe("groups of one crate under workspace-build", () => {
  // Where rustup has the other triple, as caching-runs.spec.ts checks too.
  if (otherTripleInstalled()) {
    it(
      "run a non-host triple one crate per cargo command, while the host's tasks share one command for the whole workspace",
      async () => {
        const workspace = FixtureWorkspace.create("workspace-tests");
        try {
          const other = await runNx(workspace, [
            "run-many",
            "-t",
            "check",
            "-p",
            "a",
            "b",
            `--targetTriple=${otherTriple}`,
          ]);
          expect({ status: other.status, output: other.status === 0 ? "" : other.output }).toEqual({
            status: 0,
            output: "",
          });
          expect(
            taskCalls(workspace)
              .map((call) => call.args.join(" "))
              .sort(),
          ).toEqual(
            ["a", "b"]
              .map(
                (crate) =>
                  `check --all-targets -p ${packageSpec(workspace.root, "rust", crate)} --target ${otherTriple}`,
              )
              .sort(),
          );
          workspace.cargo.clear();
          const onHost = await runNx(workspace, ["run-many", "-t", "check", "-p", "a", "b"]);
          expectStatus(onHost, 0);
          expect(taskCalls(workspace).map((call) => call.args)).toEqual([workspaceArgs("check")]);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  }
});

// Finding of the review of nxr-8f9dz2: no cargo command of a batch may write
// a file that another task of the batch stores, unless that task's own
// command runs after it.
describe("the files that a batch stores", () => {
  /** Two binary crates, each printing whether its feature extra and the cfg nx_rust_flag are on. */
  const binaries: FileChanges = Object.fromEntries(
    ["pa", "pb"].flatMap((name) => [
      [
        `rust/crates/${name}/Cargo.toml`,
        `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n\n[features]\nextra = []\n\n[lints.rust]\nunexpected_cfgs = { level = "allow" }\n`,
      ],
      [
        `rust/crates/${name}/src/main.rs`,
        'fn main() {\n    let features = if cfg!(feature = "extra") { "extra" } else { "plain" };\n    let flag = if cfg!(nx_rust_flag) { " flag" } else { "" };\n    println!("{features}{flag}");\n}\n',
      ],
    ]),
  );
  const allFeatures = (name: string): FileChanges => ({
    [`rust/crates/${name}/Cargo.toml`]: (manifest) =>
      `${manifest ?? ""}\n[package.metadata.nx.targets.build.options]\nallFeatures = true\n`,
  });
  const prints = (workspace: FixtureWorkspace, name: string) =>
    spawnSync(join(workspace.root, "rust", "target", "debug", name), {
      encoding: "utf8",
    }).stdout.trim();

  /** Builds pa and pb in one batch, then restores each from the cache alone. */
  async function buildAndRestore(workspace: FixtureWorkspace): Promise<Record<string, string>> {
    const run = await runNx(workspace, [
      "run-many",
      "-t",
      "build",
      "-p",
      "pa",
      "pb",
      "--parallel=2",
    ]);
    expect({ status: run.status, output: run.status === 0 ? "" : run.output }).toEqual({
      status: 0,
      output: "",
    });
    const restored: Record<string, string> = {};
    for (const name of ["pa", "pb"]) {
      rmSync(join(workspace.root, "rust", "target", "debug", name));
      const again = await runNx(workspace, ["run", `${name}:build`]);
      expectStatus(again, 0, name);
      restored[name] = prints(workspace, name);
    }
    return restored;
  }

  it.each<[string, string]>([["pb's own options turn all its features on", "pb"]])(
    "store each build as its own command builds it where %s",
    async (_case, own) => {
      const workspace = FixtureWorkspace.create("workspace-tests", binaries, allFeatures(own));
      try {
        const restored = await buildAndRestore(workspace);
        const other = own === "pa" ? "pb" : "pa";
        expect(restored).toEqual({ [own]: "extra", [other]: "plain" });
        for (const _check of own === "pb" ? [true] : []) {
          // The crate with its own feature set ran alone, without a stage,
          // after the build of the whole workspace, in a stage.
          workspace.cargo.clear();
          await runNx(workspace, ["run-many", "-t", "build", "-p", "pa", "pb", "--skip-nx-cache"]);
          expect(taskCalls(workspace).map((call) => call.args.join(" "))).toEqual([
            workspaceArgs("build").join(" "),
            `build -p ${packageSpec(workspace.root, "rust", own)} --all-features`,
          ]);
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
