import type { ExecutorContext, ProjectConfiguration } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredOptionsOf } from "../src/executors/declared-options";
import { type GroupMember, runGroup } from "../src/executors/group-run";
import { formGroups, planGroups } from "../src/executors/groups";
import {
  groupInvocations,
  type PluginExecutor,
  type PreparedTask,
  prepareTask,
} from "../src/executors/task";
import { parseJunit } from "../src/executors/nextest";
import { cargoExecutor } from "../src/graph/targets";
import {
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  runNx,
  taskCalls,
  taskOutput,
  testEnvironment,
} from "./harness";

// Run cargo-nextest in copies of the
// workspace-tests fixture whose workspace sets testRunner = "nextest": groups
// formed, planned and run as the batch runs them, and runs through Nx.
// cargo-nextest is the user's to install (ADR-V1-SCOPE), and the plugin
// installs nothing: where it is missing, these tests skip and say so, and
// missing-tools.spec.ts checks the task's message for a missing nextest.

/** Whether cargo finds `cargo nextest` with the tests' environment. */
function nextestInstalled(): boolean {
  const run = spawnSync("cargo", ["nextest", "--version"], {
    env: testEnvironment(),
    stdio: "ignore",
  });
  return run.status === 0;
}

const installed = nextestInstalled();
const describeWithNextest = installed ? describe : describe.skip;

/** The workspace table that chooses the nextest runner. */
const nextestRunner: FileChanges = {
  "rust/Cargo.toml": (manifest) => `${manifest}\n[workspace.metadata.nx]\ntestRunner = "nextest"\n`,
};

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

/** Prepares the `test` tasks of `crates` as the batch does. */
async function prepare(
  workspace: FixtureWorkspace,
  crates: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Prepared[]> {
  const { projects } = await workspace.graph();
  const configurations: Record<string, ProjectConfiguration> = projects;
  return crates.map((crate) => {
    const context: ExecutorContext = {
      root: workspace.root,
      cwd: workspace.root,
      isVerbose: false,
      projectName: crate,
      targetName: "test",
      target: configurations[crate].targets?.test,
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
    const options = { ...configurations[crate].targets?.test?.options };
    return {
      ...prepareTask(executor, options, context, { ...env, NX_SKIP_NX_CACHE: "true" }),
      context,
    };
  });
}

/** Forms and plans the tasks' groups, expects one that selects the whole workspace, and runs it. */
async function runWorkspaceGroup(
  workspace: FixtureWorkspace,
  tasks: readonly Prepared[],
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
  const results = await runGroup(members, false, "none");
  return Object.fromEntries(group.map((task, index) => [task.crate as string, results[index]]));
}

/**
 * The cargo calls of `test` tasks, with the path of the plugin's tool
 * configuration replaced; a run through Nx also builds the binaries that
 * the tests wait for.
 */
function calls(workspace: FixtureWorkspace): string[] {
  return taskCalls(workspace)
    .filter((call) => call.args[0] === "nextest" || call.args[0] === "test")
    .map((call) => call.args.join(" ").replace(/nx-rust:\/\S+\/nextest\.toml/, "nx-rust:FILE"));
}

function passed(results: Record<string, { success: boolean }>): string[] {
  return Object.entries(results)
    .filter(([, result]) => result.success)
    .map(([crate]) => crate)
    .sort();
}

const groupCommand = (packages: string) =>
  `nextest run --tool-config-file nx-rust:FILE --workspace --no-fail-fast --no-tests=pass -E ${packages}`;
const listCommand = (packages: string) =>
  `nextest list --message-format json --workspace -E ${packages}`;
const doctestCommand = "test --workspace --doc --no-fail-fast";

/** a's library with a test `must_run` that fails, beside its passing unit test. */
const failingMustRun: FileChanges = {
  "rust/crates/a/src/lib.rs": (source) =>
    `${source}\n#[cfg(test)]\nmod t {\n    #[test]\n    fn must_run() {\n        panic!("a's must_run fails");\n    }\n}\n`,
};

describeWithNextest("test with the nextest runner under workspace-build", () => {
  // @mara verifies REQ-TEST-RUNNER
  // @mara verifies REQ-DOCTESTS
  it(
    "runs one cargo nextest run with the filterset of the group's packages and one doctest step for the whole workspace, and runs no test of another crate",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", nextestRunner);
      try {
        const env = workspace.cargo.environment(testEnvironment({ NX_RUST_FIXTURE_FAIL: "1" }));
        const tasks = await prepare(workspace, ["a", "b"], env);
        expect(tasks.map((task) => task.testRunner)).toEqual(["nextest", "nextest"]);
        workspace.cargo.clear();
        const results = await runWorkspaceGroup(workspace, tasks);
        expect(passed(results)).toEqual(["a", "b"]);
        expect(calls(workspace)).toEqual([
          groupCommand("package(=a) | package(=b)"),
          doctestCommand,
        ]);
        expect(calls(workspace).join("\n")).not.toMatch(/--profile|--ignore-default-filter|runner/);
        // c's tests did not run: the filterset left them out.
        const rust = join(workspace.root, "rust");
        expect(existsSync(join(rust, "c-unit-test-ran"))).toBe(false);
        expect(existsSync(join(rust, "c-integration-test-ran"))).toBe(false);
        const { a, b } = results;
        expect(a.output).toMatch(/PASS .* a tests::a_unit_test/);
        expect(a.output).toMatch(/PASS .* a::it a_integration_test/);
        expect(a.output).toMatch(/Doc-tests a/);
        expect(a.output).toContain("a:test: nextest ran 2 tests of a, as its JUnit report shows.");
        expect(b.output).toMatch(/PASS .* b tests::b_unit_test/);
        expect(b.output).not.toMatch(/ a tests::a_unit_test|Doc-tests a\b/);
        expect(a.output).not.toMatch(/ b tests::b_unit_test|Doc-tests b\b/);
        for (const result of [a, b]) {
          // nextest's own lines on the run, and c's failing doctest as a warning.
          expect(result.output).toMatch(/Starting 4 tests across \d+ binar/);
          expect(result.output).toMatch(/Summary .* 4 tests run: 4 passed/);
          expect(result.output).toMatch(/warning: the doctests of `c` failed/);
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails only the task whose crate's test or doctest fails, through the JUnit report and the doctest list, and passes a crate without tests",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/crates/c/src/lib.rs":
          'pub fn c() -> u32 {\n    3\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn c_unit_test() {\n        assert_eq!(super::c(), 4, "c\'s unit test fails");\n    }\n}\n',
        "rust/crates/c/tests/it.rs": "#[test]\nfn c_integration_test() {}\n",
        // d's only tests are doctests, and one of them fails.
        "rust/crates/d/src/lib.rs": (source) =>
          source.replace("assert_ne!(d::d(), 5)", "assert_ne!(d::d(), 4)"),
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const results = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, ["a", "c", "d"], env),
        );
        expect(passed(results)).toEqual(["a"]);
        expect(results.c.output).toMatch(/c's unit test fails/);
        expect(results.c.output).toContain("c:test: a test of c failed: c tests::c_unit_test.");
        expect(results.a.output).not.toMatch(/c's unit test fails/);
        expect(results.d.output).toContain("d:test: nextest ran no test of d");
        expect(results.d.output).toMatch(/d:test: a doctest target of d failed/);
        // A group whose only crate has no test passes, and one without a
        // library has no doctest step.
        for (const [crate, steps] of [
          ["shared", [groupCommand("package(=shared)"), doctestCommand]],
          ["tool", [groupCommand("package(=tool)")]],
        ] as const) {
          workspace.cargo.clear();
          const alone = await runWorkspaceGroup(workspace, await prepare(workspace, [crate], env));
          expect(passed(alone)).toEqual([crate]);
          expect(calls(workspace)).toEqual(steps);
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails every task of the group where a crate does not compile, also outside the selection, and names that crate",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/crates/c/tests/it.rs": "#[test]\nfn broken() {\n    not_defined_anywhere();\n}\n",
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const results = await runWorkspaceGroup(
          workspace,
          await prepare(workspace, ["a", "b"], env),
        );
        expect(passed(results)).toEqual([]);
        for (const name of ["a", "b"]) {
          expect(results[name].output).toContain(
            `${name}:test: the tests of ${name} were not run: cargo nextest run stopped before running any test, because \`c\`, which is outside the selection of this run`,
          );
        }
        // The nextest step failed every task, so the doctests did not run.
        expect(calls(workspace)).toEqual([groupCommand("package(=a) | package(=b)")]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describeWithNextest("a run that nextest ends early", () => {
  /** One test at a time, a's tests first, and `extra` added to the default profile. */
  const ordered = (extra = ""): FileChanges => ({
    ...nextestRunner,
    "rust/.config/nextest.toml": `[profile.default]\ntest-threads = 1\n${extra}\n[[profile.default.overrides]]\nfilter = "package(a)"\npriority = 10\n`,
  });

  it(
    "runs every test in spite of fail-fast and max-fail in the repository's profile, so that a crate whose tests passed passes",
    async () => {
      for (const setting of ["fail-fast = true", "fail-fast = { max-fail = 1 }"]) {
        const workspace = FixtureWorkspace.create(
          "workspace-tests",
          ordered(setting),
          failingMustRun,
        );
        try {
          const env = workspace.cargo.environment(testEnvironment());
          const results = await runWorkspaceGroup(
            workspace,
            await prepare(workspace, ["a", "b"], env),
          );
          expect({ setting, passed: passed(results) }).toEqual({ setting, passed: ["b"] });
          expect(results.b.output).toContain("b:test: nextest ran 2 tests of b");
        } finally {
          workspace.remove();
        }
      }
    },
    HARNESS_TIMEOUT,
  );
});

describeWithNextest("nextest through Nx", () => {
  it(
    "runs a batched test run as one nextest run, its list where a test failed and one doctest step, gives each task its own result, and restores both from the cache",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        ...failingMustRun,
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        workspace.cargo.clear();
        const first = await runNx(workspace, ["run-many", "-t", "test", "-p", "a,b"], env);
        expectStatus(first, 1);
        // A test failed: nextest's list says which tests the run was to run.
        expect(calls(workspace)).toEqual([
          groupCommand("package(=a) | package(=b)"),
          listCommand("package(=a) | package(=b)"),
          doctestCommand,
        ]);
        expect(taskOutput(first.output, "a:test")).toContain(
          "a:test: a test of a failed: a t::must_run.",
        );
        expect(taskOutput(first.output, "b:test")).toContain("b:test: nextest ran 2 tests of b");
        expect(taskOutput(first.output, "b:test")).not.toMatch(/must_run/);

        // b passed and is restored; a failed and runs again, alone in its
        // group, whose doctest step is left out once its only task failed.
        workspace.cargo.clear();
        await runNx(workspace, ["run-many", "-t", "test", "-p", "a,b"], env);
        expect(calls(workspace)).toEqual([groupCommand("package(=a)"), listCommand("package(=a)")]);

        // On its own, without a batch, the task runs the same steps.
        workspace.cargo.clear();
        const alone = await runNx(
          workspace,
          ["run", "b:test", "--skip-nx-cache", "--batch=false"],
          env,
        );
        expectStatus(alone, 0);
        expect(alone.output).toContain("b:test: nextest ran 2 tests of b");
        expect(calls(workspace)).toEqual([groupCommand("package(=b)"), doctestCommand]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describeWithNextest("the JUnit reports of test tasks", () => {
  const folder = (workspace: FixtureWorkspace) => join(workspace.root, "rust/target/nx-rust/junit");
  /** The cases in a report, as `binary name`, with failures marked. */
  const cases = (file: string): string[] => {
    const parsed = parseJunit(readFileSync(file, "utf8"));
    if (typeof parsed === "string") throw new Error(parsed);
    return parsed
      .map(({ binary, name, failed }) => `${binary} ${name}${failed ? " failed" : ""}`)
      .sort();
  };
  const reports = (workspace: FixtureWorkspace, below = "."): Record<string, string[]> =>
    Object.fromEntries(
      readdirSync(join(folder(workspace), below))
        .filter((file) => file.endsWith(".xml"))
        .sort()
        .map((file) => [file, cases(join(folder(workspace), below, file))]),
    );

  // @mara verifies REQ-TEST-REPORTS
  // @mara verifies ADR-CRATE-TEST-REPORTS
  it(
    "keep every crate's cases across the groups of a command, and come back with a result from the cache",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        ...failingMustRun,
        // A feature set of its own puts b in a nextest run of its own.
        "rust/crates/b/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx.targets.test.options]\nallFeatures = true\n`,
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const command = ["run-many", "-t", "test", "-p", "a,b,shared"];
        workspace.cargo.clear();
        const first = await runNx(workspace, command, env);
        expectStatus(first, 1);
        expect(calls(workspace).filter((call) => call.startsWith("nextest run"))).toHaveLength(2);
        const expected = {
          "a.xml": ["a t::must_run failed", "a tests::a_unit_test", "a::it a_integration_test"],
          "b.xml": ["b tests::b_unit_test", "b::it b_integration_test"],
          "shared.xml": [],
        };
        expect(reports(workspace)).toEqual(expected);

        // b and shared are restored with their reports, and a runs again.
        rmSync(folder(workspace), { recursive: true });
        workspace.cargo.clear();
        expectStatus(await runNx(workspace, command, env), 1);
        expect(calls(workspace).filter((call) => call.startsWith("nextest run"))).toEqual([
          groupCommand("package(=a)"),
        ]);
        expect(reports(workspace)).toEqual(expected);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TEST-REPORTS
  // @mara verifies ADR-CRATE-TEST-REPORTS
  it(
    "keep the reports of a configuration apart, also from the cache and in a batch",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/crates/a/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx.targets.test.configurations.only-it]\ntest = "it"\n`,
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const run = async (...args: string[]) =>
          expectStatus(await runNx(workspace, ["run-many", "-t", "test", ...args], env), 0);
        const a = ["a tests::a_unit_test", "a::it a_integration_test"];
        const b = ["b tests::b_unit_test", "b::it b_integration_test"];
        const whole = { "a.xml": a, "b.xml": b };
        const only = { "a.xml": ["a::it a_integration_test"] };
        await run("-p", "a,b");
        expect(reports(workspace)).toEqual(whole);
        await run("-p", "a", "-c", "only-it");
        expect(reports(workspace)).toEqual(whole);
        expect(reports(workspace, "configurations/only-it")).toEqual(only);
        await run("-p", "a,b", "-c", "all-features");
        expect(reports(workspace, "configurations/all-features")).toEqual(whole);

        // Each result from the cache brings back its own report and no other.
        rmSync(folder(workspace), { recursive: true });
        workspace.cargo.clear();
        await run("-p", "a", "-c", "only-it");
        expect(reports(workspace)).toEqual({});
        expect(reports(workspace, "configurations/only-it")).toEqual(only);
        await run("-p", "a,b");
        expect(reports(workspace)).toEqual(whole);
        expect(calls(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "go to no other folder: a run that gives one fails before cargo runs, also through forwarded options",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/crates/a/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx.targets.test]\ndependsOn = [{ projects = ["rust"], target = "lockfile" }, { projects = ["b"], target = "test", options = "forward" }]\n[package.metadata.nx.targets.test.configurations.only-it]\ntest = "it"\n`,
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const refused = 'b:test: this run gives the option "junitFolder" the value ';
        for (const flag of ["--junitFolder=mine", "--junit-folder=mine", "--junitFolder=/mine"]) {
          const run = await runNx(workspace, ["run", "b:test", flag], env);
          expectStatus(run, 1);
          expect(run.output).toContain(refused);
        }
        const forwarded = await runNx(workspace, ["run", "a:test:only-it"], env);
        expectStatus(forwarded, 1);
        expect(forwarded.output).toContain(`${refused}"junit/configurations/only-it"`);
        expect(calls(workspace)).toEqual([]);
        // The same configuration has the same folder.
        expectStatus(await runNx(workspace, ["run", "a:test"], env), 0);
        expect(Object.keys(reports(workspace))).toEqual(["a.xml", "b.xml"]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "leave a repository's own junit.path to nextest, which keeps the last run's cases there",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/.config/nextest.toml": '[profile.default.junit]\npath = "junit.xml"\n',
        // b runs in a group of its own.
        "rust/crates/b/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx.targets.test.options]\nallFeatures = true\n`,
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const run = await runNx(workspace, ["run-many", "-t", "test", "-p", "a,b"], env);
        expectStatus(run, 0);
        // The group of the whole workspace runs first, so b's cases replace a's.
        expect(cases(join(workspace.root, "rust/target/nextest/default/junit.xml"))).toEqual([
          "b tests::b_unit_test",
          "b::it b_integration_test",
        ]);
        expect(existsSync(folder(workspace))).toBe(false);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TEST-REPORTS
  it(
    "follow the profile that NEXTEST_PROFILE chooses: only a junit.path of that profile replaces them",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", {
        ...nextestRunner,
        "rust/.config/nextest.toml":
          '[profile.plain]\nretries = 1\n\n[profile.own.junit]\npath = "own.xml"\n',
      });
      try {
        const own = join(workspace.root, "rust/target/nextest/own/own.xml");
        const kept = {
          "a.xml": ["a tests::a_unit_test", "a::it a_integration_test"],
          "b.xml": ["b tests::b_unit_test", "b::it b_integration_test"],
        };
        const run = async (profile?: string) => {
          const env = workspace.cargo.environment(
            testEnvironment(profile === undefined ? {} : { NEXTEST_PROFILE: profile }),
          );
          expectStatus(await runNx(workspace, ["run-many", "-t", "test", "-p", "a,b"], env), 0);
        };
        // The default profile ignores the path that another profile sets.
        await run();
        expect(reports(workspace)).toEqual(kept);
        rmSync(folder(workspace), { recursive: true });
        // A named profile inherits the plugin's path.
        await run("plain");
        expect(reports(workspace)).toEqual(kept);
        expect(existsSync(own)).toBe(false);
        // A named profile's own path wins, and the earlier reports do not stay.
        await run("own");
        expect(cases(own)).toEqual([...kept["a.xml"], ...kept["b.xml"]]);
        expect(reports(workspace)).toEqual({});
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "are written to an artifact directory outside the repository, from which the cache restores none",
    async () => {
      const workspace = FixtureWorkspace.create("workspace-tests", nextestRunner);
      const target = mkdtempSync(join(tmpdir(), "nx-rust-target-"));
      try {
        const env = workspace.cargo.environment(testEnvironment({ CARGO_TARGET_DIR: target }));
        const file = join(target, "nx-rust/junit/b.xml");
        const expected = ["b tests::b_unit_test", "b::it b_integration_test"];
        expectStatus(await runNx(workspace, ["run", "b:test", "--batch=false"], env), 0);
        expect(cases(file)).toEqual(expected);
        rmSync(file);
        workspace.cargo.clear();
        expectStatus(await runNx(workspace, ["run", "b:test", "--batch=false"], env), 0);
        expect(calls(workspace)).toEqual([]);
        expect(existsSync(file)).toBe(false);
      } finally {
        workspace.remove();
        rmSync(target, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT,
  );
});
