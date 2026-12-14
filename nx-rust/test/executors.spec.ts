import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  CargoCall,
  expectStatus,
  FileChanges,
  FixtureName,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  lockfileCalls,
  packageSpec,
  taskCalls,
  testEnvironment,
  ToolFolders,
  withoutColours,
  runnerConfig,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Checks what the plugin's executors run, with a real cargo and real Nx task
// runs. Check where cargo starts, locked mode and the crates that fmt touches, as
// far as one cargo call per task can show them. The cargo wrapper of the
// harness logs each call with its folder and arguments.

type Env = Record<string, string | undefined>;

/** Runs Nx in the workspace with static output, its colours removed. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  const { status, output } = await workspace.nx([...args, "--output-style=static"], env);
  return { status, output: withoutColours(output) };
}

/** Calls in a stable order, for runs whose tasks run in parallel. */
function sorted(calls: CargoCall[]): CargoCall[] {
  return [...calls].sort((a, b) =>
    `${a.cwd} ${a.args.join(" ")}`.localeCompare(`${b.cwd} ${b.args.join(" ")}`),
  );
}

/** Creates a fixture workspace, hands it to `test` and removes it afterwards. */
async function inFixture(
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

/**
 * Runs `test` with a `PATH` that starts with stand-ins for cargo-audit and
 * cargo-deny, which print an empty line and succeed, so that `audit` and
 * `deny` pass the executor's check for their tool and reach cargo. The tools
 * are installed neither here nor in CI, and the tests install neither;
 * missing-tools.spec.ts checks the tasks without them.
 */
async function withToolStandIns<T>(test: (env: Env) => Promise<T>): Promise<T> {
  const tools = new ToolFolders();
  try {
    tools.install(tools.path, "cargo-audit");
    tools.install(tools.path, "cargo-deny");
    return await test({ PATH: [tools.path, testEnvironment().PATH].join(delimiter) });
  } finally {
    tools.remove();
  }
}

/** Sets the options of the plugin's entry in a fixture copy's `nx.json`. */
function pluginOptions(options: object): (nxJson: string) => string {
  return (nxJson) => {
    const config = JSON.parse(nxJson);
    config.plugins = config.plugins.map((entry: string | { plugin: string }) => ({
      ...(typeof entry === "string" ? { plugin: entry } : entry),
      options,
    }));
    return JSON.stringify(config);
  };
}

/** Sets `targetDefaults` in a fixture copy's `nx.json`. */
function targetDefaults(defaults: object): (nxJson: string) => string {
  return (nxJson) => JSON.stringify({ ...JSON.parse(nxJson), targetDefaults: defaults });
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

const rust = (args: string[]): CargoCall => ({ cwd: "rust", args });

/**
 * `-p` and the package ID specification with which cargo commands other
 * than `cargo fmt` select `crate` of the workspace in `folder` of the copy.
 */
const select = (workspace: FixtureWorkspace, crate: string, folder = "rust"): string[] => [
  "-p",
  packageSpec(workspace.root, folder, crate),
];

/**
 * A call with the runner's paths written as `withoutRunner` writes them, and
 * the crates of a shared `cargo fmt` in a fixed order.
 */
const normalized = (call: CargoCall): CargoCall => {
  const args = withoutRunner(call.args.join("\u0000")).split("\u0000");
  if (args[0] !== "fmt") {
    return { ...call, args };
  }
  const head = args.filter((_, index) => args[index] !== "-p" && args[index - 1] !== "-p");
  const crates = args.flatMap((arg, index) => (args[index - 1] === "-p" ? [arg] : [])).sort();
  return { ...call, args: [...head, ...crates.flatMap((crate) => ["-p", crate])] };
};

/** The test steps of a group under workspace-build, as calls in the workspace root. */
const testSteps = (tail: string[] = [], doctests = true): CargoCall[] =>
  workspaceTestSteps(tail, doctests).map((step) =>
    rust(step.split(" ").map((word) => (word === runnerConfig ? runnerConfig : word))),
  );

describe("the cargo executor", () => {
  it(
    "runs each crate target's command in the workspace root, selecting the crate by its package ID specification, and by its package name for cargo fmt",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const result = await nx(workspace, [
          "run-many",
          "-t",
          "build",
          "check",
          "lint",
          "test",
          "fmt-check",
          "fmt",
          "bench",
          "-p",
          "perf",
          "core-lib",
        ]);

        expectStatus(result, 0);
        const calls = taskCalls(workspace);
        // The tasks of each target share their commands, which select the
        // whole workspace where they compile and each crate for cargo fmt.
        expect(sorted(calls.map(normalized))).toEqual(
          sorted([
            rust(workspaceArgs("build")),
            rust(workspaceArgs("check")),
            rust(workspaceArgs("clippy")),
            ...testSteps(),
            rust(["fmt", "--check", "-p", "core-lib", "-p", "perf"]),
            rust(["fmt", "-p", "core-lib", "-p", "perf"]),
            // Only perf has a bench target, which runs on its own.
            rust(["bench", ...select(workspace, "perf")]),
          ]),
        );
        // No flag that turns warnings into errors.
        expect(calls.flatMap((call) => call.args).filter((arg) => /^-D|warn/.test(arg))).toEqual(
          [],
        );
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "addresses a crate by its package ID specification where the project has another name",
    () =>
      // engine's project.json names the project rust-engine.
      inFixture("mixed-folders", undefined, async (workspace) => {
        const result = await nx(workspace, ["run", "rust-engine:build"]);

        expectStatus(result, 0);
        expect(taskCalls(workspace)).toEqual([
          {
            cwd: "libs/rust",
            args: workspaceArgs("build", [], false, "{workspaceRoot}/libs/rust/target"),
          },
        ]);
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "passes the flags that the options ask for, on the targets that take them",
    () =>
      inFixture(
        "crate-shapes",
        {
          "rust/crates/core/Cargo.toml": (manifest) => `${manifest}\n[features]\nextra = []\n`,
          // Switches --all-targets off for lint, as a crate's metadata will.
          "rust/crates/core/project.json": JSON.stringify({
            targets: { lint: { options: { allTargets: false } } },
          }),
        },
        async (workspace) => {
          const triple = hostTriple();
          const everyOption = [
            "--features=extra",
            "--allFeatures",
            "--noDefaultFeatures",
            "--profile=release",
            `--targetTriple=${triple}`,
            "--allTargets",
            "--noDeps",
            "--bin=migrate",
          ];
          const runs = [
            ["run", "core-lib:build", ...everyOption],
            ["run", "core-lib:check", "--allTargets=false"],
            ["run", "core-lib:lint"],
            ["run", "core-lib:test", ...everyOption],
            ["run", "core-lib:fmt", ...everyOption],
            ["run", "rust:doc", "--noDeps=false", "--features=core-lib/extra", "--profile=release"],
            ["run", "server:run", "--bin=migrate"],
          ];
          for (const args of runs) {
            const result = await nx(workspace, args);
            expectStatus(result, 0, args.join(" "));
          }

          const flags = [
            "--features",
            "extra",
            "--all-features",
            "--no-default-features",
            "--profile",
            "release",
          ];
          expect(taskCalls(workspace).map(normalized)).toEqual([
            // The host's triple keeps the build on the whole workspace.
            rust(workspaceArgs("build", [...flags, "--target", triple])),
            rust(workspaceArgs("check", [], false)),
            rust(workspaceArgs("clippy", [], false)),
            // test runs on the host triple only.
            ...testSteps(flags),
            rust(["fmt", "-p", "core-lib"]),
            rust(["doc", "--workspace", "--features", "core-lib/extra", "--profile", "release"]),
            rust(["run", ...select(workspace, "server"), "--bin", "migrate"]),
          ]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "runs a binary of each crate in a cargo call of its own",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const result = await nx(workspace, ["run-many", "-t", "run"]);

        expectStatus(result, 0);
        expect(sorted(taskCalls(workspace))).toEqual([
          rust(["run", ...select(workspace, "cli")]),
          rust(["run", ...select(workspace, "server")]),
        ]);
        // What the binaries printed: core_lib::answer() and server::port().
        expect(result.output).toMatch(/^42$/m);
        expect(result.output).toMatch(/^3042$/m);
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "passes cargo's output and exit status on to Nx",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        const passed = await nx(workspace, ["run-many", "-t", "build", "-p", "core-lib"]);
        expectStatus(passed, 0);
        expect(passed.output).toContain("Compiling core-lib v0.1.0");

        writeFileSync(
          join(workspace.root, "rust/crates/core/src/lib.rs"),
          'pub fn answer() -> u32 {\n    "not a number"\n}\n',
        );
        // Static output prints each task's output once it has finished.
        const failed = await nx(workspace, ["run-many", "-t", "build", "-p", "core-lib"]);
        expectStatus(failed, 1);
        expect(failed.output).toContain("error[E0308]: mismatched types");
        expect(failed.output).toContain("Failed tasks:");

        writeFileSync(
          join(workspace.root, "rust/crates/core/src/lib.rs"),
          "pub fn answer()->u32{42}\n",
        );
        const unformatted = await nx(workspace, ["run", "core-lib:fmt-check"]);
        expectStatus(unformatted, 1);
        expect(unformatted.output).toContain("Diff in");
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "fails a target that is not inferred and runs no cargo, alone and in a batch",
    () =>
      inFixture(
        "crate-shapes",
        {
          "rust/crates/core/project.json": JSON.stringify({
            targets: { extra: { executor: "@convesoft/nx-rust:cargo" } },
          }),
        },
        async (workspace) => {
          for (const flags of [[], ["--batch"]]) {
            const result = await nx(workspace, ["run", "core-lib:extra", ...flags]);

            expectStatus(result, 1, JSON.stringify({ flags }));
            expect(result.output).toContain(
              "core-lib:extra: @convesoft/nx-rust:cargo runs only the targets that @convesoft/nx-rust infers",
            );
          }
          expect(taskCalls(workspace)).toEqual([]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

// A `targetDefaults` entry that caches a target that the plugin leaves
// uncached already fails graph creation (target-defaults.spec.ts). The executor's check
// is the second line, for a
// configuration that the graph does not blame on a target default, such as a
// project.json in the crate's folder.
describe("a target that the plugin leaves uncached and the configuration caches", () => {
  it(
    "runs again once an empty entry keyed by the executor takes the target out",
    () =>
      inFixture(
        "crate-shapes",
        {
          "nx.json": targetDefaults({
            fmt: { cache: true },
            "@convesoft/nx-rust:cargo": {},
          }),
        },
        async (workspace) => {
          expectStatus(await nx(workspace, ["run", "core-lib:fmt"]), 0);
          expectStatus(await nx(workspace, ["run", "core-lib:fmt"]), 0);

          expect(taskCalls(workspace)).toEqual([
            rust(["fmt", "-p", "core-lib"]),
            rust(["fmt", "-p", "core-lib"]),
          ]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

describe("locked mode", () => {
  const targets = ["build", "check", "lint", "test", "fmt-check", "fmt", "bench", "run"];
  const workspaceTargets = ["doc", "update", "audit", "deny"];

  // Every target of perf, cli and the workspace project, with cargo-deny
  // configured and stand-ins for cargo-audit and cargo-deny.
  async function runAll(workspace: FixtureWorkspace, env: Env): Promise<string[]> {
    workspace.cargo.clear();
    const result = await withToolStandIns((standIns) =>
      nx(
        workspace,
        ["run-many", "-t", ...targets, ...workspaceTargets, "-p", "perf", "cli", "rust"],
        { ...env, ...standIns },
      ),
    );
    expectStatus(result, 0);
    return [...taskCalls(workspace), ...lockfileCalls(workspace)]
      .map((call) => {
        expect(call.cwd).toBe("rust");
        return normalized(call).args.join(" ");
      })
      .sort();
  }

  // The commands of runAll with the locked option, sorted.
  const locked = (workspace: FixtureWorkspace): string[] => {
    const [cli, perf] = ["cli", "perf"].map((crate) => select(workspace, crate).join(" "));
    // The tasks of each target share their commands.
    return [
      "audit",
      `bench ${perf} --locked`,
      workspaceArgs("build", ["--locked"]).join(" "),
      workspaceArgs("check", ["--locked"]).join(" "),
      workspaceArgs("clippy", ["--locked"]).join(" "),
      "deny --locked check",
      "doc --no-deps --workspace --locked",
      "fmt --check -p cli -p perf",
      "fmt -p cli -p perf",
      `run ${cli} --locked`,
      ...workspaceTestSteps(["--locked"]),
      "update",
      "update --workspace --locked",
    ].sort();
  };

  it(
    "passes --locked with the locked option to every command but update and fmt",
    () =>
      inFixture(
        "crate-shapes",
        { "nx.json": pluginOptions({ locked: true }), "rust/deny.toml": "" },
        async (workspace) => {
          expect(await runAll(workspace, {})).toEqual(locked(workspace));
        },
      ),
    HARNESS_TIMEOUT,
  );

  // Every executor reads the variable the same way, so one task shows the
  // order of the variable and the option. Without either, every test of the
  // executors above runs its commands without --locked.
  it.each<[string, object, [Env, boolean][]]>([
    ["with NX_RUST_LOCKED=true", {}, [[{ NX_RUST_LOCKED: "true" }, true]]],
  ])(
    "passes --locked as it says %s",
    (_case, options, cases) =>
      inFixture("crate-shapes", { "nx.json": pluginOptions(options) }, async (workspace) => {
        for (const [env, passed] of cases) {
          workspace.cargo.clear();
          expectStatus(await nx(workspace, ["run", "perf:check", "--skip-nx-cache"], env), 0);

          const flag = passed ? ["--locked"] : [];
          expect(lockfileCalls(workspace)).toEqual([rust(["update", "--workspace", ...flag])]);
          expect(taskCalls(workspace)).toEqual([rust(workspaceArgs("check", flag))]);
        }
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "fails a task when NX_RUST_LOCKED is neither true nor false, alone and in a batch",
    () =>
      inFixture("crate-shapes", undefined, async (workspace) => {
        for (const flags of [[], ["--batch"]]) {
          // fmt-check depends on no lockfile task, which would fail first.
          const result = await nx(workspace, ["run", "core-lib:fmt-check", ...flags], {
            NX_RUST_LOCKED: "1",
          });
          expect(workspace.cargoCalls().filter((call) => call.args[0] === "update")).toEqual([]);

          expectStatus(result, 1, JSON.stringify({ flags }));
          expect(result.output).toContain(
            'NX_RUST_LOCKED is "1", but it has to be true or false. Unset it to use the "locked" option of the @convesoft/nx-rust entry in nx.json.',
          );
        }
        expect(taskCalls(workspace)).toEqual([]);
      }),
    HARNESS_TIMEOUT,
  );

  it(
    "fails graph creation when the locked option is neither true nor false",
    () =>
      inFixture(
        "crate-shapes",
        { "nx.json": pluginOptions({ locked: "yes" }) },
        async (workspace) => {
          await expect(workspace.graph()).rejects.toThrow(
            '"locked" in the options of the @convesoft/nx-rust entry in nx.json is "yes", but it has to be true or false.',
          );
        },
      ),
    HARNESS_TIMEOUT,
  );

  // internal gets a path dependency on core-lib, which Cargo.lock does not list yet.
  const newDependency: FileChanges = {
    "rust/crates/internal/Cargo.toml": (manifest) =>
      `${manifest}\n[dependencies]\ncore-lib = { path = "../core" }\n`,
  };
  const lockfile = (workspace: FixtureWorkspace) =>
    readFileSync(join(workspace.root, "rust/Cargo.lock"), "utf8");

  it(
    "lets a task update Cargo.lock as plain cargo does",
    () =>
      inFixture("crate-shapes", newDependency, async (workspace) => {
        const before = lockfile(workspace);
        expectStatus(await nx(workspace, ["run", "internal:check"]), 0);
        const afterTask = lockfile(workspace);

        writeFileSync(join(workspace.root, "rust/Cargo.lock"), before);
        const plain = spawnSync("cargo", ["check", "--all-targets", "-p", "internal"], {
          cwd: join(workspace.root, "rust"),
          env: testEnvironment(),
          encoding: "utf8",
        });
        expectStatus(plain, 0);

        expect(afterTask).not.toEqual(before);
        expect(afterTask).toEqual(lockfile(workspace));
      }),
    HARNESS_TIMEOUT,
  );
});

describe("fmt", () => {
  it(
    "formats the crates that have projects and no other crate",
    () =>
      // lib depends by path on vendor/parser, outside the workspace, which
      // the plugin's entry excludes; it excludes the member app as well.
      inFixture(
        "vendored-crate",
        {
          "nx.json": (nxJson) => {
            const config = JSON.parse(nxJson);
            config.plugins[0].exclude.push("rust/crates/app/**");
            return JSON.stringify(config);
          },
        },
        async (workspace) => {
          const sources = [
            "rust/crates/app/src/lib.rs",
            "rust/crates/lib/src/lib.rs",
            "vendor/parser/src/lib.rs",
            "vendor/lexer/src/lib.rs",
          ];
          // The same code, badly formatted.
          for (const source of sources) {
            const file = join(workspace.root, source);
            writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\n\n\n"));
          }
          const before = workspace.files();

          const result = await nx(workspace, ["run-many", "-t", "fmt"]);

          expectStatus(result, 0);
          expect(taskCalls(workspace)).toEqual([rust(["fmt", "-p", "lib"])]);
          const after = workspace.files();
          const changed = Object.keys(after).filter((path) => after[path] !== before[path]);
          expect(changed).toEqual(["rust/crates/lib/src/lib.rs"]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

describe("a mixed repository", () => {
  it(
    "runs a JS lint target and clippy in one nx run-many -t lint",
    () =>
      inFixture(
        "subfolder-workspace",
        {
          "web/project.json": JSON.stringify({
            name: "web",
            targets: { lint: { command: "echo web lint ran" } },
          }),
        },
        async (workspace) => {
          const result = await nx(workspace, ["run-many", "-t", "lint"]);

          expectStatus(result, 0);
          expect(result.output).toContain("web lint ran");
          // The four crates' lint tasks share one clippy of the whole workspace.
          expect(taskCalls(workspace)).toEqual([rust(workspaceArgs("clippy"))]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});
