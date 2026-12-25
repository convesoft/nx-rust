import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type Env,
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  holdCargo,
  lockfileCalls,
  defaultToolchain,
  otherToolchain,
  runNx,
  sortedCalls,
  taskCalls,
  testEnvironment,
  withoutColours,
  taskOutput,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";
import { nxRunVariables, taskNameVariables } from "../src/executors/task-env";

// Exercise Nx with --batch. group-run.spec.ts covers multi-crate groups.

/** How Nx marks a task that it restored from the cache, with or without copying outputs. */
const hit = String.raw`\[(?:local cache|existing outputs match the cache, left as is)\]`;

/** The tasks that Nx says it restored from the cache, sorted. */
const restoredTasks = (output: string) =>
  [...output.matchAll(new RegExp(String.raw`nx run (\S+)[^\n]*?${hit}`, "g"))]
    .map((match) => match[1])
    .sort();

/** The tasks that Nx lists as failed at the end of a run, sorted. */
function failedTasks(output: string): string[] {
  const list = /Failed tasks:\n\n((?:- \S+\n?)+)/.exec(output)?.[1] ?? "";
  return [...list.matchAll(/^- (\S+)$/gm)].map((match) => match[1]).sort();
}

/** What Nx printed for one task, which the test expects it to print. */
function taskBlock(output: string, task: string): string {
  const block = taskOutput(output, task);
  if (block === "") {
    throw new Error(`Nx printed no block for ${task}:\n${output}`);
  }
  const end = block.search(/\n\s*NX\s+(Running|Successfully|Ran|Running target)/);
  return end === -1 ? block : block.slice(0, end);
}

/** Runs Nx after forgetting the logged cargo calls. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args, env);
}

/** The keys under which Nx's cache holds entries, sorted. */
function cacheEntries(workspace: FixtureWorkspace): string[] {
  const folder = join(workspace.root, ".nx", "cache");
  return existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => /^\d+$/.test(name))
        .sort()
    : [];
}

/** The task calls of cargo, as their arguments, in a stable order, the runner's paths left out. */
function calls(workspace: FixtureWorkspace): string[] {
  return sortedCalls(taskCalls(workspace)).map((call) => withoutRunner(call.args.join(" ")));
}

/** The check of the whole workspace that a group of check tasks shares. */
const checkAll = workspaceArgs("check").join(" ");

const crates = ["base", "breakable", "dep", "devuser", "indep", "scripted", "user"];

/** batch-groups' crate breakable no longer compiles. */
const brokenLibrary: FileChanges = {
  "rust/crates/breakable/src/lib.rs": "pub fn breakable() -> u32 {\n    not_defined_anywhere\n}\n",
};

describe("a batch of the plugin's tasks", () => {
  it(
    "runs the tasks of each target in shared cargo commands without --batch, one check and three test steps, each task with its own status and output; run on its own, each task runs its group's steps itself",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups");
      try {
        // A fresh copy: nothing is stored yet, and this run stores every task.
        const batched = await nx(workspace, ["run-many", "-t", "check", "test"]);
        expectStatus(batched, 0);
        expect(batched.output).toMatch(/Running 14 tasks with @convesoft\/nx-rust:cargo\b/);
        expect(calls(workspace)).toEqual([checkAll, ...workspaceTestSteps()].sort());
        for (const crate of crates) {
          // Each task's output holds its own crate's part of the command.
          const check = taskBlock(batched.output, `${crate}:check`);
          // A crate with a build script compiles it first: cargo says Compiling.
          expect(check).toMatch(new RegExp(`(Checking|Compiling) ${crate} v0\\.1\\.0`));
          expect(check).toMatch(/Finished `dev` profile/);
          for (const other of crates.filter((other) => other !== crate)) {
            expect(check).not.toMatch(new RegExp(`(Checking|Compiling) ${other} v`));
          }
          expect(taskBlock(batched.output, `${crate}:test`)).toMatch(/test result: ok\./);
        }
        expect(taskBlock(batched.output, "dep:test")).toMatch(/dep_is_two \.\.\. ok/);
        expect(taskBlock(batched.output, "base:test")).not.toMatch(/dep_is_two/);
        expect(taskBlock(batched.output, "base:test")).toMatch(/Doc-tests base/);
        expect(taskBlock(batched.output, "dep:test")).not.toMatch(/Doc-tests base/);

        // A second run restores every task without a cargo call.
        const again = await nx(workspace, ["run-many", "-t", "check", "test"]);
        expectStatus(again, 0);
        expect(restoredTasks(again.output)).toEqual(
          crates.flatMap((crate) => [`${crate}:check`, `${crate}:test`]).sort(),
        );
        expect(taskCalls(workspace)).toEqual([]);

        // With --batch=false, each task runs the steps of its group itself,
        // which select the whole workspace as well.
        const sample = ["base", "dep"];
        const alone = await nx(workspace, [
          "run-many",
          "-t",
          "check",
          "test",
          "-p",
          ...sample,
          "--skip-nx-cache",
          "--batch=false",
        ]);
        expectStatus(alone, 0);
        expect(alone.output).not.toMatch(/Running \d+ tasks with @convesoft\/nx-rust/);
        const ran = calls(workspace);
        expect(ran.filter((call) => call === checkAll)).toHaveLength(sample.length);
        expect(ran.filter((call) => call === workspaceTestSteps()[0])).toHaveLength(sample.length);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "stores each task under the key it has without a batch: Nx's hasher gives both runs the same keys, a second run restores every task without a cargo call, and either run restores what the other stored",
    async () => {
      const sample = ["base", "dep"];
      const targets = ["run-many", "-t", "check", "test", "build", "doc", "-p", ...sample, "rust"];
      const tasks = [
        ...sample.flatMap((crate) => [`${crate}:build`, `${crate}:check`, `${crate}:test`]),
        "rust:doc",
      ].sort();
      const batched = FixtureWorkspace.create("batch-groups");
      const unbatched = FixtureWorkspace.create("batch-groups");
      try {
        const first = await nx(batched, [...targets, "--batch"]);
        expectStatus(first, 0);
        expect(first.output).toMatch(/Running 3 tasks with @convesoft\/nx-rust:cargo-outputs/);
        const keys = cacheEntries(batched);
        expect(keys).toHaveLength(tasks.length);

        const again = await nx(batched, [...targets, "--batch"]);
        expectStatus(again, 0);
        expect(restoredTasks(again.output)).toEqual(tasks);
        expect(taskCalls(batched)).toEqual([]);
        expect(lockfileCalls(batched)).toHaveLength(1);

        const without = await nx(batched, [...targets, "--batch=false"]);
        expectStatus(without, 0);
        expect(restoredTasks(without.output)).toEqual(tasks);
        expect(taskCalls(batched)).toEqual([]);

        // The same tasks run without a batch in a copy with an empty cache:
        // Nx's own hasher gives them the keys that the batched run stored.
        const plain = await nx(unbatched, [...targets, "--batch=false"]);
        expectStatus(plain, 0);
        expect(cacheEntries(unbatched)).toEqual(keys);
        const restored = await nx(unbatched, [...targets, "--batch"]);
        expectStatus(restored, 0);
        expect(restoredTasks(restored.output)).toEqual(tasks);
        expect(taskCalls(unbatched)).toEqual([]);
      } finally {
        batched.remove();
        unbatched.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails only the task of the crate whose test fails",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", {
        "rust/crates/indep/tests/it.rs":
          '#[test]\nfn indep_is_three() {\n    assert_eq!(indep::indep(), 4, "indep is not four");\n}\n',
      });
      try {
        const run = await nx(workspace, ["run-many", "-t", "test"]);
        expectStatus(run, 1);
        expect(failedTasks(run.output)).toEqual(["indep:test"]);
        expect(taskBlock(run.output, "indep:test")).toMatch(/indep is not four/);
        expect(taskBlock(run.output, "base:test")).not.toMatch(/indep is not four/);
        // Nx stored the others, and runs only the failed one again, in a group
        // that builds the whole workspace; once its test binaries have
        // failed, its doctest step is left out.
        const again = await nx(workspace, ["run-many", "-t", "test"]);
        expect(restoredTasks(again.output)).toEqual(
          crates.filter((crate) => crate !== "indep").map((crate) => `${crate}:test`),
        );
        expect(calls(workspace)).toEqual(workspaceTestSteps().slice(0, 2).sort());
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails in check and test the tasks of a crate that does not compile, of one whose build script fails and of those that need them, and the others still succeed",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", brokenLibrary, {
        "rust/crates/scripted/build.rs":
          'fn main() {\n    panic!("the build script of scripted fails");\n}\n',
      });
      try {
        const run = await nx(workspace, ["run-many", "-t", "check", "test"]);
        expectStatus(run, 1);
        // check keeps going after an error: only the failed crates and those
        // that need them fail. The test build stops at a compile error, so
        // every test task of the group fails.
        expect(failedTasks(run.output)).toEqual(
          [
            "breakable:check",
            "devuser:check",
            "scripted:check",
            "user:check",
            ...crates.map((crate) => `${crate}:test`),
          ].sort(),
        );
        expect(taskBlock(run.output, "breakable:check")).toMatch(/not_defined_anywhere/);
        // In the order in which cargo reported them.
        expect(taskBlock(run.output, "user:check")).toMatch(
          /cargo reported (`breakable` and `scripted`|`scripted` and `breakable`) as failed/,
        );
        expect(taskBlock(run.output, "scripted:check")).toMatch(
          /the build script of scripted fails/,
        );
        const indep = taskBlock(run.output, "indep:test");
        expect(indep).toContain(
          "indep:test: the tests of indep were not run: cargo test --no-run stopped before running any test, because ",
        );
        // In the order in which cargo reported them.
        expect(indep).toMatch(
          /because (`breakable` and `scripted`|`scripted` and `breakable`) did not compile/,
        );
        expect(taskBlock(run.output, "base:check")).not.toMatch(/not_defined_anywhere/);
        // Nothing of the step is stored: a second run runs every test task again.
        const again = await nx(workspace, ["run-many", "-t", "test"]);
        expect(restoredTasks(again.output)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

/**
 * Two ways of running a task that change what Nx gives its process, each run
 * alone and with `--batch`: a plain process, and Nx's pseudo-terminal, in
 * which Nx starts a single task only where the command runs in a terminal.
 * {@link FixtureWorkspace.nxInTerminal} gives a command a terminal through
 * util-linux's `script`, which macOS lacks: the way in a terminal runs on
 * Linux only, which is where CI runs (`RISK-MACOS-UNVERIFIED`).
 */
const waysOfRunning: { name: string; args: string[]; terminal?: boolean }[] = [
  { name: "static", args: ["--output-style=static"] },
  ...(process.platform === "linux"
    ? [
        {
          name: "stream-without-prefixes in a terminal",
          args: ["--output-style=stream-without-prefixes"],
          terminal: true,
        },
      ]
    : []),
];

/** Sets entries of a fixture copy's nx.json. */
function nxJsonWith(entries: object): (nxJson: string | undefined) => string {
  return (nxJson) => `${JSON.stringify({ ...JSON.parse(nxJson ?? "{}"), ...entries }, null, 2)}\n`;
}

// The variables that differ between any two nx commands, batched or not:
// the process ids of the nx command, the plugin's id of the command, the
// command's own arguments, which here differ in --batch, and `_`, which the
// shell behind `script -c` in `nxInTerminal` sets to the node executable while
// a direct spawn leaves it as whatever executable started the test runner.
const perCommand = ["NX_INVOCATION_ANCESTOR_PIDS", "NX_RUST_COMMAND_ID", "NX_RUST_NX_COMMAND", "_"];

/**
 * An integration test and a build script of batch-groups' crate indep that
 * write their whole environment, which is cargo's with what cargo adds for
 * them. The workspace keeps indep alone, without its other test, so that
 * each run of indep:test, a test of the whole workspace, compiles one crate
 * and runs rustdoc on one library without doctests: what the dumps compare
 * is the environment that the task's cargo gets, which the other crates do
 * not change. indep stays a library, so that its test depends on no build
 * of an executable and its build script writes its dump last in the doctest
 * step, which, like a build, runs without the test runner.
 */
const environmentDumps: FileChanges = {
  ...Object.fromEntries(
    crates.filter((name) => name !== "indep").map((name) => [`rust/crates/${name}`, null]),
  ),
  "rust/crates/indep/tests/it.rs": null,
  "rust/Cargo.lock":
    '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "indep"\nversion = "0.1.0"\n',
  "rust/crates/indep/tests/environment.rs":
    '#[test]\nfn dump_environment() {\n    let mut vars: Vec<String> = std::env::vars().map(|(k, v)| format!("{k}={v}")).collect();\n    vars.sort();\n    std::fs::write(concat!(env!("CARGO_TARGET_TMPDIR"), "/test-env.txt"), vars.join("\\0")).unwrap();\n}\n',
  "rust/crates/indep/build.rs":
    'fn main() {\n    println!("cargo::rerun-if-changed=always-missing");\n    let mut vars: Vec<String> = std::env::vars().map(|(k, v)| format!("{k}={v}")).collect();\n    vars.sort();\n    let target = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp");\n    std::fs::create_dir_all(&target).unwrap();\n    std::fs::write(target.join("build-env.txt"), vars.join("\\0")).unwrap();\n}\n',
};

/** The environment that one of {@link environmentDumps} wrote, read and removed. */
function readDump(workspace: FixtureWorkspace, name: string): Record<string, string> {
  const file = join(workspace.root, "rust/target/tmp", name);
  const content = readFileSync(file, "utf8");
  rmSync(file);
  return Object.fromEntries(
    content
      .split("\0")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/**
 * Runs indep:test once for each way, alone and with `--batch`, each run
 * succeeding, and returns the environments that the test and the build script
 * wrote, by run. Every way runs with the `TERM` that
 * {@link FixtureWorkspace.nxInTerminal} gives a terminal, so that the tasks'
 * environments do not differ in it.
 */
async function dumpsOfRuns(
  workspace: FixtureWorkspace,
  env: Env,
): Promise<Record<string, Record<string, string>>> {
  const dumps: Record<string, Record<string, string>> = {};
  for (const way of waysOfRunning) {
    for (const batch of [false, true]) {
      const args = [
        ...(batch
          ? ["run-many", "-t", "test", "-p", "indep", "--batch"]
          : ["run", "indep:test", "--batch=false"]),
        "--skip-nx-cache",
        ...way.args,
      ];
      const name = `${way.name}${batch ? ", in a batch" : ""}`;
      const wayEnv = { TERM: "xterm-256color", ...env };
      const run = way.terminal
        ? await workspace.nxInTerminal(args, wayEnv)
        : await workspace.nx(args, wayEnv);
      expect({
        name,
        status: run.status,
        output: run.status === 0 ? "" : withoutColours(run.output),
      }).toEqual({ name, status: 0, output: "" });
      dumps[`${name}: test`] = readDump(workspace, "test-env.txt");
      dumps[`${name}: build script`] = readDump(workspace, "build-env.txt");
    }
  }
  return dumps;
}

/**
 * Expects every test's and every build script's environment of `dumps` to be
 * the first one's, apart from {@link perCommand}, and returns the first
 * test's.
 */
function expectOneEnvironment(
  dumps: Record<string, Record<string, string>>,
): Record<string, string> {
  const without = (dumped: Record<string, string>) =>
    Object.fromEntries(Object.entries(dumped).filter(([name]) => !perCommand.includes(name)));
  for (const kind of ["test", "build script"]) {
    const [first, ...others] = Object.entries(dumps).filter(([name]) => name.endsWith(`: ${kind}`));
    for (const [name, dumped] of others) {
      expect({ name, env: without(dumped) }).toEqual({ name, env: without(first[1]) });
    }
  }
  return dumps[Object.keys(dumps).find((name) => name.endsWith(": test")) as string];
}

describe("the environment of a task in a batch", () => {
  // @mara verifies ADR-TASK-NAME-VARIABLES
  it(
    "is the environment that the task's cargo gets alone or in a batch, in a pseudo-terminal or not, apart from what differs between any two nx commands",
    async () => {
      const workspace = FixtureWorkspace.create("batch-groups", environmentDumps, {
        // Dotenv files that define a variable that Nx sets itself and refer
        // to one another, which the check lets through.
        "rust/crates/indep/.env": "NX_RUST_TEST_CRATE_DOTENV=crate\nFORCE_COLOR=1\n",
        ".env.test":
          "NX_RUST_TEST_TARGET_DOTENV=${NX_RUST_TEST_CRATE_DOTENV}-test\nNX_RUST_TEST_FROM_COMMAND=${NX_RUST_TEST_COMMAND_VALUE}\n",
        // No analytics prompt in a terminal, and no daemon.
        "nx.json": nxJsonWith({ analytics: false, useDaemonProcess: false }),
      });
      // The daemon is switched off in nx.json, so that every command has the
      // same environment. The command also has variables that Nx removes from a
      // task, or leaves without a value, and that Nx's pseudo-terminal would
      // give back from the nx process: NX_SET_CLI, NX_ORIGINAL_FORCE_COLOR,
      // which Nx sets for FORCE_COLOR=0, and NX_TASK_TARGET_CONFIGURATION of a
      // task that ran the command.
      const env = {
        NX_DAEMON: undefined,
        NX_ISOLATE_PLUGINS: "true",
        NX_RUST_TEST_COMMAND_VALUE: "command",
        NX_SET_CLI: "from the command",
        FORCE_COLOR: "0",
        NX_TASK_TARGET_CONFIGURATION: "outer",
      };
      try {
        const first = expectOneEnvironment(await dumpsOfRuns(workspace, env));
        // Nx's per-task layer, but for the variables that name the task's
        // project, and the task's dotenv files are there.
        expect(first).toMatchObject({
          NX_TASK_TARGET_TARGET: "test",
          NX_TUI: "false",
          NX_FORKED_TASK_EXECUTOR: "true",
          NX_CLI_SET: "true",
          NX_RUST_TEST_CRATE_DOTENV: "crate",
          NX_RUST_TEST_TARGET_DOTENV: "crate-test",
          NX_RUST_TEST_FROM_COMMAND: "command",
        });
        // What tells a task how Nx runs and records it is in none, nor what
        // the pseudo-terminal would give back.
        for (const name of [
          ...nxRunVariables,
          ...taskNameVariables,
          "NX_TASK_TARGET_CONFIGURATION",
        ]) {
          expect({ name, value: first[name] }).toEqual({ name, value: undefined });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});

// A crate's .env chooses another installed toolchain than rustup's default,
// whatever the default is: 1.91.0 beside a default stable, or stable where
// the tests run with 1.91.0 as the default.
const chosenToolchain = otherToolchain();
const fallbackToolchain = defaultToolchain();
(chosenToolchain !== undefined && fallbackToolchain !== undefined ? describe : describe.skip)(
  "a batch with another toolchain",
  () => {
    it(
      `runs a crate whose .env sets RUSTUP_TOOLCHAIN with that toolchain, ${chosenToolchain}, and the others with rustup's default, ${fallbackToolchain}`,
      async () => {
        // A unit test that checks the toolchain that compiled it, which
        // rustup gives the compiler as RUSTUP_TOOLCHAIN, by its full name.
        const toolchain = (check: string) =>
          `\n#[cfg(test)]\nmod toolchain {\n    #[test]\n    fn toolchain() {\n        let toolchain = option_env!("RUSTUP_TOOLCHAIN").unwrap_or_default();\n        assert!(${check}, "{toolchain}");\n    }\n}\n`;
        const workspace = FixtureWorkspace.create("batch-groups", {
          "rust/crates/dep/.env": `RUSTUP_TOOLCHAIN=${chosenToolchain}\n`,
          "rust/crates/dep/src/lib.rs": (source) =>
            `${source}${toolchain(`toolchain.starts_with("${chosenToolchain}-")`)}`,
          "rust/crates/indep/src/lib.rs": (source) =>
            `${source}${toolchain(`toolchain == "${fallbackToolchain}"`)}`,
        });
        try {
          const run = await nx(workspace, [
            "run-many",
            "-t",
            "test",
            "-p",
            "dep",
            "indep",
            "--batch",
          ]);
          expect(taskBlock(run.output, "dep:test")).toMatch(/toolchain::toolchain \.\.\. ok/);
          expect(taskBlock(run.output, "indep:test")).toMatch(/toolchain::toolchain \.\.\. ok/);
          expectStatus(run, 0);
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  },
);

// binary-tests: every binary prints "plain" as cargo build writes it, and
// "extra" as cargo test rewrites it in the crates whose test waits for their
// build, until a test batch puts back what build stored;
// gated's binary needs a feature that no run turns on.
const binaries = ["app", "benched", "harnessless", "showcase", "timed", "unit", "untested"];

/** Runs cargo in binary-tests' Cargo workspace, with nothing logged. */
function cargo(workspace: FixtureWorkspace, ...args: string[]): void {
  execFileSync("cargo", args, {
    cwd: join(workspace.root, "rust"),
    env: testEnvironment(),
    stdio: "pipe",
  });
}

/** What each binary in the artifact directory prints, by name; absent ones left out. */
function printed(workspace: FixtureWorkspace): Record<string, string> {
  return Object.fromEntries(
    binaries.flatMap((name) => {
      const file = join(workspace.root, "rust", "target", "debug", name);
      return existsSync(file) ? [[name, execFileSync(file, { encoding: "utf8" }).trim()]] : [];
    }),
  );
}

/**
 * The crates of binary-tests whose executables a whole-workspace cargo test
 * replaces, untested's through its `test = false` target, which the `test`
 * option can select.
 */
const waitedBuilds = ["app", "benched", "gated", "harnessless", "untested"];

describe("the two batch executors", () => {
  it.each<[string, string[]]>([["build test", ["-t", "build", "test"]]])(
    "store a crate's build before the batch of its test starts, so that the build entry holds what cargo build writes (run-many %s)",
    async (_case, targets) => {
      const workspace = FixtureWorkspace.create("binary-tests");
      // Plain cargo warms the build directory for both executables.
      cargo(workspace, "build", "-p", "app");
      cargo(workspace, "test", "-p", "app", "--no-run");
      const hold = holdCargo("test");
      try {
        const run = nx(workspace, ["run-many", ...targets, "-p", "app", "--batch"], hold.env);
        await hold.held();
        // While app's cargo test waits, Nx has stored app's build and those
        // of the other crates whose executables its whole-workspace cargo
        // test replaces, which app's test waits for, unless the run excludes
        // task dependencies.
        const whileHeld = cacheEntries(workspace);
        hold.release();
        const { status, output } = await run;
        expectStatus({ status, output }, 0);
        expect(whileHeld).toHaveLength(
          targets.includes("--exclude-task-dependencies") ? 1 : waitedBuilds.length,
        );
        expect(output).toMatch(/test runs_the_executable_that_cargo_test_built \.\.\. ok/);
        // The test batch put back what the command's build stored, also
        // where the command names test alone or excludes task dependencies.
        expect(printed(workspace).app).toBe("plain");
        if (targets.includes("--exclude-task-dependencies")) {
          // A run that excludes task dependencies stores what no later run
          // restores; there is nothing more to compare.
          return;
        }
        rmSync(join(workspace.root, "rust", "target", "debug", "app"));
        const restored = await nx(workspace, ["run", "app:build"]);
        expectStatus(restored, 0);
        expect(taskCalls(workspace)).toEqual([]);
        expect(printed(workspace).app).toBe("plain");
      } finally {
        hold.release();
        hold.remove();
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
