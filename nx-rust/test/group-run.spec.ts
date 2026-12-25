import type { ExecutorContext, ProjectConfiguration } from "@nx/devkit";
import {
  type OutputCrate,
  parseJsonStep,
  readJsonStep,
  reportedCdylibFiles,
} from "../src/executors/cargo-output";
import { withDeniedWarnings } from "../src/executors/denied-warnings";
import { declaredOptionsOf } from "../src/executors/declared-options";
import { formGroups } from "../src/executors/groups";
import { type GroupMember, runGroup } from "../src/executors/group-run";
import {
  groupInvocations,
  type PluginExecutor,
  type PreparedTask,
  prepareTask,
} from "../src/executors/task";
import { cargoExecutor, cargoOutputsExecutor, outputsTargets } from "../src/graph/targets";
import {
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  packageSpec,
  testEnvironment,
} from "./harness";

// Run a group of several crates with one cargo
// command per step, with a real cargo in copies of the
// batch-groups fixture: the group runner that the batch executor uses for
// every group. These tests form their groups as the batch does and select
// each crate with -p, as a strategy that selects crates does (`hakari` and
// `cargo`, nxr-k64tm5); workspace-build.spec.ts covers groups that select the
// whole workspace.

const executors: Record<string, PluginExecutor> = {
  cargo: {
    name: cargoExecutor,
    shortName: "cargo",
    declared: declaredOptionsOf(cargoExecutor),
    serves: (target) => !outputsTargets.has(target) && target !== "run" && target !== "lockfile",
  },
  outputs: {
    name: cargoOutputsExecutor,
    shortName: "cargo-outputs",
    declared: declaredOptionsOf(cargoOutputsExecutor),
    serves: (target) => outputsTargets.has(target),
  },
};

/** A crate of batch-groups whose library does not compile. */
const brokenLibrary: FileChanges = {
  "rust/crates/breakable/src/lib.rs": "pub fn breakable() -> u32 {\n    not_defined_anywhere\n}\n",
};

/** indep's integration test fails. */
const failingTest: FileChanges = {
  "rust/crates/indep/tests/it.rs":
    '#[test]\nfn indep_is_three() {\n    assert_eq!(indep::indep(), 4, "indep is not four");\n}\n',
};

interface Prepared extends PreparedTask {
  context: ExecutorContext;
}

/**
 * Prepares the tasks of `target` of `crates` as the batch does, each with an
 * executor context of its own whose task graph holds nothing else, so that
 * no task checks the lockfile's digests or the order of `test` and `build`,
 * which the batch tests through Nx check. The build input check is left out
 * here too: it needs the project graph of a real Nx run.
 */
async function prepare(
  workspace: FixtureWorkspace,
  target: string,
  crates: readonly string[],
  env: NodeJS.ProcessEnv = workspace.cargo.environment(testEnvironment()),
  layers: { own?: Record<string, unknown>; configuration?: Record<string, unknown> } = {},
): Promise<Prepared[]> {
  const { projects } = await workspace.graph();
  const configurations: Record<string, ProjectConfiguration> = projects;
  return crates.map((crate) => {
    const configured = configurations[crate].targets?.[target];
    // The target as Nx gives it: options of its own, which the crate's
    // table, a project.json or targetDefaults set, without the configuration's.
    const ownTarget =
      layers.own === undefined || configured === undefined
        ? configured
        : { ...configured, options: { ...configured.options, ...layers.own } };
    const context: ExecutorContext = {
      root: workspace.root,
      cwd: workspace.root,
      isVerbose: false,
      projectName: crate,
      targetName: target,
      target: ownTarget,
      projectsConfigurations: { version: 2, projects: configurations },
      nxJsonConfiguration: {},
      // As Nx gives it to an executor: a node for each project, which Nx's
      // getEnvFilesForTask reads for the task's dotenv files.
      projectGraph: {
        nodes: Object.fromEntries(
          Object.entries(configurations).map(([name, data]) => [name, { name, type: "lib", data }]),
        ),
        dependencies: {},
      },
      taskGraph: { tasks: {}, dependencies: {}, continuousDependencies: {}, roots: [] },
    };
    const executor = outputsTargets.has(target as never) ? executors.outputs : executors.cargo;
    const options = { ...ownTarget?.options, ...layers.configuration };
    const { records: _records, ...prepared } = prepareTask(executor, options, context, {
      ...env,
      NX_SKIP_NX_CACHE: "true",
    });
    return { ...prepared, context };
  });
}

/** Forms the tasks' groups with sharing on, expects one, and runs it. */
async function runShared(
  workspace: FixtureWorkspace,
  tasks: readonly Prepared[],
): Promise<Record<string, { success: boolean; output: string }>> {
  const groups = formGroups(tasks, true);
  expect(groups).toHaveLength(1);
  const [group] = groups;
  const invocations = groupInvocations(group, workspace.root);
  const members: GroupMember[] = group.map((task, index) => {
    const invocation = invocations[index];
    if (typeof invocation === "string") {
      throw new Error(invocation);
    }
    return { prepared: task, invocation, context: task.context };
  });
  const results = await runGroup(members);
  return Object.fromEntries(group.map((task, index) => [task.crate as string, results[index]]));
}

/** The task calls of cargo that the wrapper logged, as their arguments, `metadata` included. */
function calls(workspace: FixtureWorkspace): string[] {
  return workspace.cargoCalls().map((call) => call.args.join(" "));
}

/** How the plugin selects `crate` of batch-groups, as the wrapper logs it. */
function spec(workspace: FixtureWorkspace, crate: string): string {
  return packageSpec(workspace.root, "rust", crate);
}

function passed(results: Record<string, { success: boolean }>): string[] {
  return Object.entries(results)
    .filter(([, result]) => result.success)
    .map(([crate]) => crate)
    .sort();
}

const all = ["base", "breakable", "dep", "devuser", "indep", "scripted", "user"];

describe("a group of several crates", () => {
  // @mara verifies REQ-BATCHING
  // @mara verifies ADR-BATCH-EXECUTOR
  it(
    "runs one check for all its crates, with --keep-going and JSON messages, selecting each by the specifications of one cargo metadata call",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups");
      try {
        const tasks = await prepare(workspace, "check", all);
        workspace.cargo.clear();
        const results = await runShared(workspace, tasks);
        expect(passed(results)).toEqual(all);
        expect(calls(workspace)).toEqual([
          "metadata --format-version 1 --no-deps",
          [
            "check --all-targets --keep-going --message-format=json",
            ...all.map((crate) => `-p ${spec(workspace, crate)}`),
          ].join(" "),
        ]);
        // Each task's output holds its own crate's lines and not another's.
        expect(results.base.output).toMatch(/Checking base v0\.1\.0/);
        expect(results.base.output).not.toMatch(/Checking indep v0\.1\.0/);
        expect(results.indep.output).toMatch(/Checking indep v0\.1\.0/);
        expect(results.base.output).toMatch(/Finished `dev` profile/);
        expect(results.base.output).not.toMatch(/"reason":/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BATCHING
  it(
    "fails in a build the crate that does not compile and the crates that need it, from the JSON artifacts",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", brokenLibrary);
      try {
        const crates = ["base", "breakable", "dep", "user"];
        const tasks = await prepare(workspace, "build", crates);
        workspace.cargo.clear();
        const results = await runShared(workspace, tasks);
        expect(passed(results)).toEqual(["base", "dep"]);
        // For the cached builds' artifact directory, one report
        // of Cargo's directories, and one of the members, for the group.
        expect(calls(workspace)).toEqual([
          "metadata --format-version 1 --no-deps --manifest-path {workspaceRoot}/rust/Cargo.toml",
          "metadata --format-version 1 --no-deps",
          [
            "build --keep-going --message-format=json",
            ...crates.map((crate) => `-p ${spec(workspace, crate)}`),
          ].join(" "),
        ]);
        expect(results.user.output).toContain(
          "user:build: cargo did not report this target of user as built: the library. cargo reported `breakable` as failed",
        );
        expect(results.base.output).not.toMatch(/not_defined_anywhere/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BATCHING
  // @mara verifies ADR-BATCH-EXECUTOR
  it(
    "runs one cargo test with --no-fail-fast, and a failing test fails its crate's task and no other",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", failingTest);
      try {
        const crates = ["base", "dep", "indep"];
        const tasks = await prepare(workspace, "test", crates);
        workspace.cargo.clear();
        const results = await runShared(workspace, tasks);
        expect(passed(results)).toEqual(["base", "dep"]);
        expect(calls(workspace)).toEqual([
          "metadata --format-version 1 --no-deps",
          ["test --no-fail-fast", ...crates.map((crate) => `-p ${spec(workspace, crate)}`)].join(
            " ",
          ),
        ]);
        expect(results.indep.output).toMatch(/indep is not four/);
        expect(results.indep.output).toMatch(
          /indep:test: a test target of indep failed: `-p indep --test it`\./,
        );
        // Each crate's blocks are its own: the doctest of base runs in base's.
        expect(results.base.output).toMatch(/Doc-tests base/);
        expect(results.base.output).toMatch(
          /test crates\/base\/src\/lib\.rs - base \(line 3\) \.\.\. ok/,
        );
        expect(results.dep.output).not.toMatch(/Doc-tests base/);
        expect(results.base.output).not.toMatch(/indep is not four/);
        expect(results.dep.output).toMatch(/dep_is_two \.\.\. ok/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BATCHING
  it(
    "fails every test task of the step after a compile error, naming the crate that did not compile and saying that the other tests were not run",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", brokenLibrary);
      try {
        const results = await runShared(
          workspace,
          await prepare(workspace, "test", ["base", "breakable", "indep"]),
        );
        expect(passed(results)).toEqual([]);
        for (const crate of ["base", "breakable", "indep"]) {
          expect(results[crate].output).toContain(
            `${crate}:test: the tests of ${crate} were not run: cargo test stopped before running any test, because \`breakable\` did not compile. The tests of every crate of this cargo command were not run.`,
          );
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("the groups of a batch", () => {
  it(
    "put tasks into one group only where their commands differ in nothing but their crates, and an ignored option splits no group",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", {
        // An option that the executor does not know, with different values.
        "rust/crates/base/project.json": JSON.stringify({
          targets: { check: { options: { passWithNoTests: true } } },
        }),
        "rust/crates/dep/project.json": JSON.stringify({
          targets: { check: { options: { passWithNoTests: false } } },
        }),
        // Options that shape the command: a profile, and the switch for --all-targets.
        "rust/crates/indep/project.json": JSON.stringify({
          targets: { check: { options: { profile: "release" } } },
        }),
        "rust/crates/scripted/project.json": JSON.stringify({
          targets: { check: { options: { allTargets: false } } },
        }),
      });
      try {
        const env = workspace.cargo.environment(testEnvironment());
        const tasks = await prepare(
          workspace,
          "check",
          ["base", "dep", "indep", "user", "scripted"],
          env,
        );
        expect(tasks[0].warnings).toEqual([
          expect.stringContaining("base:check: ignoring option `passWithNoTests`"),
        ]);
        const crates = (groups: Prepared[][]) =>
          groups.map((group) => group.map((task) => task.crate));
        expect(crates(formGroups(tasks, true))).toEqual([
          ["base", "dep", "user"],
          ["indep"],
          ["scripted"],
        ]);
        // The batch's own grouping, with sharing on.
        expect(crates(formGroups(tasks))).toEqual([
          ["base", "dep", "user"],
          ["indep"],
          ["scripted"],
        ]);
        // Without sharing, every task is a group of its own.
        expect(crates(formGroups(tasks, false))).toEqual([
          ["base"],
          ["dep"],
          ["indep"],
          ["user"],
          ["scripted"],
        ]);
        // Another environment splits a group.
        const other = await prepare(workspace, "check", ["dep"], {
          ...env,
          RUSTFLAGS: "--cfg nx_rust_other",
        });
        expect(crates(formGroups([tasks[0], other[0], tasks[3]], true))).toEqual([
          ["base", "user"],
          ["dep"],
        ]);
        // Tasks of two kinds never share a group.
        const tests = await prepare(workspace, "test", ["base"], env);
        expect(crates(formGroups([tasks[0], tests[0]], true))).toEqual([["base"], ["base"]]);
        // A feature set that the crate's own options give it shares no group,
        // also with tasks to which a configuration gives the same flags; the configuration's tasks do.
        const fromConfiguration = await prepare(workspace, "check", ["base", "user"], env, {
          configuration: { allFeatures: true },
        });
        const own = await prepare(workspace, "check", ["dep"], env, { own: { allFeatures: true } });
        expect(own[0].ownFeatureSet).toBe(true);
        expect(fromConfiguration.map((task) => task.ownFeatureSet)).toEqual([undefined, undefined]);
        expect(
          crates(formGroups([fromConfiguration[0], own[0], fromConfiguration[1]], true)),
        ).toEqual([["base", "user"], ["dep"]]);
        expect(crates(formGroups([own[0], fromConfiguration[0]], true))).toEqual([
          ["dep"],
          ["base"],
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("the output of a command for several crates, where it is not whole", () => {
  const crates: OutputCrate[] = ["base", "dep"].map((name) => ({
    task: `${name}:test`,
    name,
    spec: `path+file:///repo/rust/crates/${name}#0.1.0`,
    selection: {},
  }));
  const passedNames = (outcomes: { passed: boolean }[]) =>
    crates.filter((_, index) => outcomes[index].passed).map((crate) => crate.name);

  // @mara verifies REQ-BATCHING
  it("reads warnings and libraries behind progress bars without treating arbitrary prefixes as Cargo messages", () => {
    const bar = "    Building [==>    ] 1/3: base\r";
    const artifact = JSON.stringify({
      reason: "compiler-artifact",
      package_id: crates[0].spec,
      target: { name: "base", kind: ["cdylib"] },
      filenames: ["libbase.so", "libbase.rlib", "base.wasm"],
    });
    const warning = JSON.stringify({
      reason: "compiler-message",
      package_id: crates[0].spec,
      message: { level: "warning", rendered: "warning: unused" },
    });
    const parsed = parseJsonStep(
      [
        "Download 50%\r" + artifact,
        bar + "    Building [==>                            ] 1/8:...\r" + artifact,
        "    Building [==>                          ] 1/8 \r" + warning,
        '    Building [======>                      ] 2/8:…\r{"reason":"build-finished","success":true}',
      ].join("\n"),
    );
    const outcomes = readJsonStep(parsed, { kind: "succeeded" }, crates, false);
    expect(passedNames(outcomes)).toEqual(["base", "dep"]);
    expect(outcomes[0].output).toContain("warning: unused");
    const denied = withDeniedWarnings(
      outcomes,
      parsed.messages,
      crates.map((crate) => crate.task),
      () => ({ source: "CARGO_BUILD_WARNINGS is deny" }),
    );
    expect(passedNames(denied)).toEqual([]);
    expect(denied[1].message).toContain("cargo reported warnings in `base`");
    expect(reportedCdylibFiles(parsed.artifacts, /\.so$/).get(crates[0].spec)).toEqual([
      "libbase.so",
    ]);
    expect(reportedCdylibFiles(parsed.artifacts, /\.wasm$/).get(crates[0].spec)).toEqual([
      "base.wasm",
    ]);
  });
});
