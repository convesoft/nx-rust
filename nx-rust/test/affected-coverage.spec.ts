import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { diffRelativeVariables } from "../src/executors/affected";
import { readContextRecord } from "../src/executors/baseline-context";
import { baselineCommits } from "../src/executors/test-mode";
import {
  cargoAffectedFolder,
  commitAll,
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  gitIn,
  HARNESS_TIMEOUT,
  initGitRepository,
  llvmTools,
  runNx,
  taskOutput,
  testEnvironment,
  writeBaselineContext,
} from "./harness";

// The plugin selects tests and widens the selection against a baseline
// collected by cargo-affected in the affected-tests fixture. These
// runs need cargo-affected, llvm-cov and llvm-profdata (the llvm-tools
// component) and cargo-nextest; where one is missing they are skipped. The
// collections run at -j 4 with four test threads on a fixture of five small
// crates.

function nextestInstalled(): boolean {
  return (
    spawnSync("cargo", ["nextest", "--version"], { env: testEnvironment(), stdio: "ignore" })
      .status === 0
  );
}

const affectedFolder = cargoAffectedFolder();
const llvm = llvmTools();
const llvmFolder = "folder" in llvm ? llvm.folder : undefined;
const missing = [
  ...(affectedFolder === undefined
    ? [
        "cargo-affected is not installed (on PATH, in the Cargo home or in NX_RUST_TEST_CARGO_AFFECTED)",
      ]
    : []),
  ...("problem" in llvm ? [llvm.problem] : []),
  ...(nextestInstalled() ? [] : ["cargo-nextest is not installed"]),
];
const describeReal = missing.length === 0 ? describe : describe.skip;

/** The environment of a collection and of an Nx command, with the real tools on `PATH`. */
function realEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = testEnvironment({ CARGO_BUILD_JOBS: "4", NEXTEST_TEST_THREADS: "4", ...extra });
  return {
    ...base,
    PATH: [affectedFolder, llvmFolder, base.PATH].filter(Boolean).join(delimiter),
  };
}

/** A copy of `affected-tests` in a git repository, with a baseline that cargo-affected collected. */
class CollectedFixture {
  readonly workspace: FixtureWorkspace;
  readonly rust: string;
  readonly head: string;

  /**
   * @param layout `subfolder` keeps the Cargo workspace in `rust/`, below the
   *   top of the git repository; `top` moves it to the repository root.
   */
  constructor(
    readonly layout: "subfolder" | "top" = "subfolder",
    files: FileChanges = {},
  ) {
    this.workspace = FixtureWorkspace.create("affected-tests", files);
    if (layout === "top") {
      const from = join(this.workspace.root, "rust");
      for (const entry of readdirSync(from)) {
        renameSync(join(from, entry), join(this.workspace.root, entry));
      }
      rmSync(from, { recursive: true });
      this.edit("crates/app/Cargo.toml", (text) => text.replace("../../../shared", "../../shared"));
      this.edit("crates/app/tests/data.rs", (text) =>
        text.replace("../../../shared", "../../shared"),
      );
    }
    this.rust = layout === "top" ? this.workspace.root : join(this.workspace.root, "rust");
    execFileSync("cargo", ["metadata", "--format-version", "1", "--offline"], {
      cwd: this.rust,
      env: testEnvironment(),
      stdio: "ignore",
    });
    this.head = initGitRepository(this.workspace.root);
  }

  /** A path of the fixture's Cargo workspace, relative to the repository root. */
  path(inWorkspace: string): string {
    return this.layout === "top" ? inWorkspace : `rust/${inWorkspace}`;
  }

  /** The folder of the git repository. */
  get top(): string {
    return this.workspace.root;
  }

  /** Collects coverage at `HEAD` as the collection target does, and writes its record. */
  async collect(args: string[] = []): Promise<void> {
    const env = realEnv();
    const run = spawnSync(
      "cargo",
      ["affected", "collect", ...args, "--", "--workspace", "--no-fail-fast"],
      { cwd: this.rust, env: { ...env, ...diffRelativeVariables(env) }, encoding: "utf8" },
    );
    if (run.status !== 0) {
      throw new Error(`cargo affected collect failed:\n${run.stdout}${run.stderr}`);
    }
    await writeBaselineContext(
      this.workspace,
      this.rust,
      this.workspace.cargo.environment(realEnv()),
    );
  }

  write(path: string, text: string): void {
    const file = join(this.workspace.root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }

  edit(path: string, change: (text: string) => string): void {
    const file = join(this.workspace.root, path);
    writeFileSync(file, change(readFileSync(file, "utf8")));
  }

  /** Puts the files back at `HEAD`, keeping ignored files such as the baseline. */
  reset(): void {
    gitIn(this.top, ["reset", "-q", "--hard", "HEAD"]);
    gitIn(this.top, ["clean", "-q", "-fd"]);
  }

  /** Runs the tests of every crate and returns, per crate, its count and its lines. */
  async run(env: NodeJS.ProcessEnv = this.workspace.cargo.environment(realEnv())) {
    const crates = ["basics", "macros", "app", "runner", "consumer"];
    const run = await runNx(
      this.workspace,
      ["run-many", "-t", "test", "-p", crates.join(","), "--skip-nx-cache"],
      env,
    );
    if (run.status !== 0) {
      throw new Error(`The affected run failed:\n${run.output}`);
    }
    if (process.env.NX_RUST_TEST_DEBUG_AFFECTED) {
      console.log(
        run.output
          .split("\n")
          .filter((line) => /:test: (runs|no test)/.test(line))
          .join("\n"),
      );
    }
    const counts = Object.fromEntries(
      crates.map((crate) => {
        const output = taskOutput(run.output, `${crate}:test`);
        const ran = new RegExp(`${crate}:test: nextest ran (\\d+|no) tests? of ${crate}`).exec(
          output,
        );
        const none = output.includes(`${crate}:test: no test of ${crate} is selected`);
        return [
          crate,
          ran === null ? (none ? 0 : "not run") : ran[1] === "no" ? 0 : Number(ran[1]),
        ];
      }),
    );
    return { counts, output: run.output };
  }

  remove(): void {
    this.workspace.remove();
  }
}

/** Every crate's count of tests in the full suite. */
const fullSuite = { basics: 2, macros: 1, app: 4, runner: 2, consumer: 1 };

// @mara verifies ADR-TEST-SELECTOR
// @mara verifies REQ-AFFECTED-TESTS
describeReal("affected runs against a baseline that cargo-affected collected", () => {
  let fixture: CollectedFixture;

  beforeAll(async () => {
    fixture = new CollectedFixture();
    await fixture.collect();
  }, HARNESS_TIMEOUT * 3);

  afterAll(() => fixture?.remove());

  afterEach(() => fixture.reset());

  it(
    "runs only the tests that cover a changed function, in a workspace below the top of its git repository",
    async () => {
      fixture.edit("rust/crates/basics/src/math.rs", (text) => text.replace("x * 3", "x + x + x"));
      const { counts, output } = await fixture.run();

      // runner's integration tests and consumer's tests can start runner's
      // binary, which links basics.
      expect(counts).toEqual({ basics: 1, macros: 0, app: 0, runner: 1, consumer: 1 });
      expect(taskOutput(output, "basics:test")).toContain(
        "basics:test: runs a subset of its tests for this change: 1 test of basics",
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "runs the other selected tests after a test file is deleted, and all tests of its crate after it is renamed",
    async () => {
      const file = join(fixture.top, "rust/crates/app/tests/data.rs");
      fixture.edit("rust/crates/app/src/lib.rs", (text) =>
        text.replace("basics::double(3)", "basics::double(1 + 2)"),
      );
      rmSync(file);
      const deleted = await fixture.run();
      expect(deleted.counts).toEqual({ basics: 0, macros: 0, app: 2, runner: 0, consumer: 0 });

      fixture.reset();
      rmSync(file);
      const only = await fixture.run();
      expect(only.counts).toEqual({ basics: 0, macros: 0, app: 0, runner: 0, consumer: 0 });

      fixture.reset();
      renameSync(file, join(fixture.top, "rust/crates/app/tests/renamed.rs"));
      const renamed = await fixture.run();
      expect(renamed.counts).toEqual({ basics: 0, macros: 0, app: 4, runner: 0, consumer: 0 });
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "widens a build script, proc-macro source, a declared file outside the workspace folder and a file that a test reads",
    async () => {
      fixture.edit("rust/crates/basics/build.rs", (text) => `${text}// changed\n`);
      expect((await fixture.run()).counts).toEqual({ ...fullSuite, macros: 0 });
      fixture.reset();

      fixture.edit("rust/crates/macros/src/lib.rs", (text) =>
        text.replace("    42\n", "    40 + 2\n"),
      );
      expect((await fixture.run()).counts).toEqual({
        ...fullSuite,
        basics: 0,
        runner: 0,
        consumer: 0,
      });
      fixture.reset();

      fixture.write("shared/data.txt", "ok\n\n");
      expect((await fixture.run()).counts).toEqual({
        basics: 0,
        macros: 0,
        app: 4,
        runner: 0,
        consumer: 0,
      });
      fixture.reset();

      fixture.write("rust/crates/app/tests/expected.txt", "ok \n");
      expect((await fixture.run()).counts).toEqual({
        basics: 0,
        macros: 0,
        app: 4,
        runner: 0,
        consumer: 0,
      });
      fixture.reset();

      // A file that is an input of no crate adds nothing.
      fixture.write("notes/README.md", "notes\n");
      expect((await fixture.run()).counts).toEqual({
        basics: 0,
        macros: 0,
        app: 0,
        runner: 0,
        consumer: 0,
      });
      fixture.reset();

      // Cargo configuration runs every test of the group.
      fixture.write("rust/.cargo/config.toml", '[env]\nAFFECTED_FIXTURE = "1"\n');
      expect((await fixture.run()).counts).toEqual(fullSuite);
    },
    HARNESS_TIMEOUT * 4,
  );

  it(
    "runs the integration tests of a binary's crate and all tests of its dependents after a change that only the binary calls",
    async () => {
      fixture.edit("rust/crates/basics/src/math.rs", (text) =>
        text.replace("x * 4", "x + x + x + x"),
      );
      const { counts, output } = await fixture.run();

      // Coverage holds no row of quadruple. cargo-affected 0.4.1 selects every
      // test that ran the file, and later builds know that none of them calls
      // it. The plugin adds runner's integration tests and consumer's tests.
      expect(counts).toMatchObject({ macros: 0, runner: 1, consumer: 1 });
      expect([
        { basics: 2, app: 1 },
        { basics: 0, app: 0 },
      ]).toContainEqual({ basics: counts.basics, app: counts.app });
      expect(taskOutput(output, "runner:test")).toContain("every integration test of runner");
      expect(taskOutput(output, "consumer:test")).toContain("runs all tests of consumer");
    },
    HARNESS_TIMEOUT,
  );

  it(
    "sees both paths of a rename, a deleted file and an untracked file",
    async () => {
      gitIn(fixture.top, ["mv", "rust/crates/app/tests/data.rs", "rust/crates/app/tests/files.rs"]);
      const renamed = await fixture.run();
      expect(renamed.counts).toEqual({
        basics: 0,
        macros: 0,
        app: fullSuite.app,
        runner: 0,
        consumer: 0,
      });
      fixture.reset();

      rmSync(join(fixture.rust, "crates/app/tests/expected.txt"));
      fixture.edit("rust/crates/app/tests/data.rs", (text) =>
        text.replace(/#\[test\]\nfn expected_text[\s\S]*?\n}\n/, ""),
      );
      const deleted = await fixture.run();
      expect(deleted.counts).toEqual({ basics: 0, macros: 0, app: 3, runner: 0, consumer: 0 });
      fixture.reset();

      fixture.write("rust/crates/basics/notes.txt", "untracked\n");
      const untracked = await fixture.run();
      expect(untracked.counts).toEqual({ ...fullSuite, macros: 0 });
    },
    HARNESS_TIMEOUT * 3,
  );
});

describeReal("affected runs against more than one collection", () => {
  it(
    "selects the same tests where the workspace is the top of its git repository",
    async () => {
      const fixture = new CollectedFixture("top");
      try {
        await fixture.collect();
        fixture.edit(fixture.path("crates/basics/src/math.rs"), (text) =>
          text.replace("x * 3", "x + x + x"),
        );
        expect((await fixture.run()).counts).toEqual({
          basics: 1,
          macros: 0,
          app: 0,
          runner: 1,
          consumer: 1,
        });
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );
});

// Builds of cargo-affected with and without the coverage of started binaries both report 0.4.1, so
// the baseline tells which one ran. CI has the release, which must keep the widening.
// @mara verifies ADR-AFFECTED-TESTS-WIDENING
describeReal("affected runs with executableCoverage", () => {
  it.each(["top", "subfolder"] as const)(
    "leaves the tests that can start a binary to coverage only where the baseline follows the binary (workspace: %s)",
    async (layout) => {
      const fixture = new CollectedFixture(layout, {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx.project.targets.coverage-baseline.options]\nexecutableCoverage = true\n`,
        "rust/crates/runner/tests/other.rs": "#[test]\nfn starts_nothing() {}\n",
        // A test of another crate that starts the binary of its own build.
        "rust/crates/consumer/tests/start.rs": [
          "#[test]",
          "fn starts_runner() {",
          "    let own = std::env::current_exe().unwrap();",
          '    let runner = own.ancestors().map(|folder| folder.join("debug/runner")).find(|file| file.is_file());',
          '    let runner = runner.unwrap_or_else(|| panic!("no runner above {own:?}"));',
          "    assert!(std::process::Command::new(runner).status().unwrap().success());",
          "}",
          "",
        ].join("\n"),
      });
      try {
        const env = fixture.workspace.cargo.environment(realEnv());
        const collected = await runNx(
          fixture.workspace,
          ["run-many", "-t", "coverage-baseline"],
          env,
        );
        expectStatus(collected, 0);
        const record = readContextRecord(fixture.rust);
        const follows = startedCoverage(fixture.rust);
        expect("context" in record && record.context.executables).toEqual(
          follows ? ["runner"] : [],
        );

        // Only the binary calls quadruple, and only prints_four and starts_runner start the binary.
        fixture.edit(fixture.path("crates/basics/src/math.rs"), (text) =>
          text.replace("x * 4", "x + x + x + x"),
        );
        const { counts } = await fixture.run();
        expect({ runner: counts.runner, consumer: counts.consumer }).toEqual(
          follows ? { runner: 1, consumer: 1 } : { runner: 2, consumer: 2 },
        );

        // Coverage cannot narrow a build script, so the binary's tests all run.
        fixture.reset();
        fixture.edit(fixture.path("crates/basics/build.rs"), (text) => `${text}// changed\n`);
        const script = await fixture.run();
        expect(script.counts).toMatchObject({ runner: 3, consumer: 2 });
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 4,
  );
});

// @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
// @mara verifies REQ-SELECTION-SAFETY
describeReal("a collection with skipDependencyCoverage", () => {
  it(
    "leaves a git dependency uninstrumented, but not one that compiles code of a patched local crate, and selects as before",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "nx-rust-git-crates-"));
      const crates = join(outside, "crates");
      const url = `file://${crates}`;
      const crate = (name: string, source: string, dependencies = "") => {
        mkdirSync(join(crates, name, "src"), { recursive: true });
        writeFileSync(
          join(crates, name, "Cargo.toml"),
          `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${dependencies}`,
        );
        writeFileSync(join(crates, name, "src", "lib.rs"), source);
      };
      crate("leaf", "pub fn one() -> i32 {\n    1\n}\n");
      // The workspace patches `basics` to its own crate, whose generic function `mid` compiles.
      crate("basics", "pub fn same<T>(x: T) -> T {\n    x\n}\n");
      crate(
        "mid",
        "pub fn same() -> i32 {\n    basics::same(1)\n}\n",
        `[dependencies]\nbasics = { git = "${url}" }\n`,
      );
      initGitRepository(crates);
      const fixture = new CollectedFixture("top");
      try {
        const home = { CARGO_HOME: join(outside, "home"), CARGO_NET_OFFLINE: "false" };
        const env = fixture.workspace.cargo.environment(realEnv(home));
        fixture.edit(
          "Cargo.toml",
          (text) => `${text}\n[patch."${url}"]\nbasics = { path = "crates/basics" }\n`,
        );
        fixture.edit(
          "crates/basics/Cargo.toml",
          (text) => `${text}\n[dependencies.leaf]\ngit = "${url}"\n`,
        );
        fixture.edit(
          "crates/basics/src/math.rs",
          (text) =>
            `${text.replace("x * 3", "x * 3 * leaf::one()")}\npub fn same<T>(x: T) -> T {\n    x\n}\n`,
        );
        fixture.edit("crates/basics/src/lib.rs", (text) =>
          text.replace("quadruple, triple", "quadruple, same, triple"),
        );
        fixture.edit(
          "crates/app/Cargo.toml",
          (text) => `${text}\n[dev-dependencies.mid]\ngit = "${url}"\n`,
        );
        fixture.write(
          "crates/app/tests/patched.rs",
          "#[test]\nfn through_mid() {\n    assert_eq!(mid::same(), 1);\n}\n",
        );
        execFileSync("cargo", ["fetch"], { cwd: fixture.rust, env, stdio: "ignore" });
        commitAll(fixture.top, "use git crates");

        const instrumented = (folder: string, name: string) => {
          const parent = join(fixture.rust, "target", "affected", folder);
          const files = readdirSync(parent, { recursive: true, encoding: "utf8" }).filter((file) =>
            new RegExp(`lib${name}-[0-9a-f]+\\.rlib$`).test(file),
          );
          expect(files.length).toBeGreaterThan(0);
          return files.some((file) => readFileSync(join(parent, file)).includes("__llvm_covfun"));
        };
        const collect = async (args: string[]) =>
          expectStatus(
            await runNx(fixture.workspace, ["run-many", "-t", "coverage-baseline", ...args], env),
            0,
          );
        const select = async (from: string, to: string) => {
          fixture.edit("crates/basics/src/math.rs", (text) => text.replace(from, to));
          const { counts, output } = await fixture.run(env);
          expect(taskOutput(output, "basics:test")).not.toContain("runs the full suite");
          fixture.reset();
          return counts;
        };
        const edits = [
          ["x * 3 * leaf::one()", "leaf::one() * x * 3"],
          ["    x\n}", "    let y = x;\n    y\n}"],
        ] as const;

        await collect([]);
        expect(instrumented("build", "leaf")).toBe(true);
        const before = [await select(...edits[0]), await select(...edits[1])];
        // Only the test that goes through `mid` runs the generic function.
        expect(before[1]).toMatchObject({ basics: 0, app: 1 });

        await collect(["--skipDependencyCoverage"]);
        expect(instrumented("build-local", "leaf")).toBe(false);
        expect(instrumented("build-local", "mid")).toBe(true);
        expect(instrumented("build-local", "basics")).toBe(true);
        expect([await select(...edits[0]), await select(...edits[1])]).toEqual(before);
      } finally {
        fixture.remove();
        rmSync(outside, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT * 6,
  );
});

/** Whether the baseline files a function that only the binary of `runner` calls under its test. */
function startedCoverage(workspaceRoot: string): boolean {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  // Another way of opening it leaves a -wal file, which makes every affected run a full one.
  const location = pathToFileURL(join(workspaceRoot, "target", "affected", "coverage.db"));
  location.searchParams.set("immutable", "1");
  const connection = new DatabaseSync(location, { readOnly: true });
  try {
    return (
      connection
        .prepare(
          "SELECT 1 FROM test_regions WHERE binary_id = 'runner::cli' AND source_file LIKE '%crates/basics/src/math.rs' LIMIT 1",
        )
        .get() !== undefined
    );
  } finally {
    connection.close();
  }
}

describeReal("the coverage baseline target with the real cargo-affected", () => {
  // @mara verifies REQ-BASELINE
  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  // @mara verifies REQ-SELECTION-SAFETY
  it(
    "selects tests only for crates whose .env.test value matches the collection",
    async () => {
      const fixture = new CollectedFixture("subfolder", {
        "rust/Cargo.toml": (manifest) => `${manifest}envInputs = ["AFFECTED_FIXTURE_MODE"]\n`,
        ".env.test": "AFFECTED_FIXTURE_MODE=shared\n",
        "rust/crates/app/.env.test": "AFFECTED_FIXTURE_MODE=app\n",
        "rust/crates/runner/.env.test": "AFFECTED_FIXTURE_MODE=runner\n",
      });
      const testEnv = { ...realEnv(), AFFECTED_FIXTURE_MODE: undefined };
      const collectAndRun = async (mode?: string) => {
        const collected = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], {
          ...testEnv,
          AFFECTED_FIXTURE_MODE: mode,
        });
        expectStatus(collected, 0);
        fixture.edit("rust/crates/basics/src/math.rs", (text) =>
          text.replace("x * 3", "x + x + x"),
        );
        return fixture.run(testEnv);
      };
      const mismatch =
        "was collected in another context: the variable AFFECTED_FIXTURE_MODE differs";
      try {
        const unset = await collectAndRun();
        expect(unset.counts).toEqual(fullSuite);
        expect(taskOutput(unset.output, "basics:test")).toContain(mismatch);

        fixture.reset();
        const shared = await collectAndRun("shared");
        expect(shared.counts).toEqual({ basics: 1, macros: 0, app: 4, runner: 2, consumer: 1 });
        expect(taskOutput(shared.output, "basics:test")).toContain("runs a subset of its tests");
        for (const task of ["app:test", "runner:test"]) {
          expect(taskOutput(shared.output, task)).toContain(mismatch);
        }

        fixture.reset();
        const app = await collectAndRun("app");
        expect(app.counts).toEqual({ ...fullSuite, app: 0 });
        expect(taskOutput(app.output, "runner:test")).toContain(mismatch);
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );

  it(
    "collects a baseline that an affected run narrows with, and that a run in another context does not stand for",
    async () => {
      // The workspace declares an environment input and a runtime input that
      // reads a file outside the repository.
      const fixture = new CollectedFixture("subfolder", {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}envInputs = ["AFFECTED_FIXTURE_MODE"]\nruntimeInputs = ["cat ../outside-baseline.txt"]\n`,
      });
      const outside = join(fixture.workspace.root, "..", "outside-baseline.txt");
      const env = (extra: Record<string, string | undefined> = {}) =>
        fixture.workspace.cargo.environment(realEnv({ AFFECTED_FIXTURE_MODE: "a", ...extra }));
      try {
        writeFileSync(outside, "one\n");
        const collected = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], env());
        expectStatus(collected, 0);
        expect(collected.output).toContain(
          "rust:coverage-baseline: collects the coverage of every test into an empty database with cargo affected collect, because the baseline has no record of the context of its last collection, as on the first run or after a collection that failed or was stopped, so the coverage it holds cannot be kept.",
        );
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [fixture.head] });

        fixture.edit("rust/crates/basics/src/math.rs", (text) =>
          text.replace("x * 3", "x + x + x"),
        );
        expect((await fixture.run(env())).counts).toEqual({
          basics: 1,
          macros: 0,
          app: 0,
          runner: 1,
          consumer: 1,
        });
        // The baseline was collected with four test threads.
        const threads = await fixture.run(env({ NEXTEST_TEST_THREADS: undefined }));
        expect(threads.counts).toEqual({ basics: 1, macros: 0, app: 0, runner: 1, consumer: 1 });

        const variable = await fixture.run(env({ AFFECTED_FIXTURE_MODE: "b" }));
        expect(variable.counts).toEqual(fullSuite);
        expect(taskOutput(variable.output, "basics:test")).toContain(
          "was collected in another context: the variable AFFECTED_FIXTURE_MODE differs",
        );

        writeFileSync(outside, "two\n");
        const runtime = await fixture.run(env());
        expect(runtime.counts).toEqual(fullSuite);
        expect(taskOutput(runtime.output, "basics:test")).toContain(
          "the output of the runtime input `cat ../outside-baseline.txt` differs",
        );
        writeFileSync(outside, "one\n");

        const features = await runNx(
          fixture.workspace,
          ["run", "basics:test", "--features=extra", "--skip-nx-cache"],
          env(),
        );
        expectStatus(features, 0);
        expect(features.output).toContain("basics:test: runs the full suite, because the baseline");
        expect(features.output).toContain("--features (none at the collection, extra now) differs");

        const host = /^host: (\S+)$/m.exec(
          execFileSync("rustc", ["-vV"], { env: env(), encoding: "utf8" }),
        )?.[1];
        const triple = await fixture.run(env({ CARGO_BUILD_TARGET: host }));
        expect(triple.counts).toEqual(fullSuite);
        expect(taskOutput(triple.output, "basics:test")).toContain(
          `the target triple (host ${host} at the collection,`,
        );

        // Committed, a change that coverage can narrow is re-collected with --diff, and the
        // record is written again.
        fixture.reset();
        fixture.edit("rust/crates/app/src/lib.rs", (text) => `${text}\nfn unused() {}\n`);
        commitAll(fixture.top, "change app");
        const again = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], env());
        expectStatus(again, 0);
        expect(again.output).toContain(
          "rust:coverage-baseline: re-collects the coverage of the affected and new tests with cargo affected collect --diff",
        );
        // The tests that --diff did not re-collect keep their older
        // collection; the run selects with the new record.
        fixture.edit("rust/crates/basics/src/math.rs", (text) => text.replace("x * 2", "x + x"));
        const afterDiff = await fixture.run(env());
        fixture.reset();
        expect(afterDiff.counts.macros).toBe(0);
        expect(taskOutput(afterDiff.output, "basics:test")).toContain(
          "basics:test: runs a subset of its tests for this change",
        );

        // A full collection that only replaces a usable baseline leaves that one after a failure.
        const usable = {
          record: readContextRecord(fixture.rust),
          ...baselineCommits(fixture.rust),
        };
        fixture.edit("rust/crates/macros/src/lib.rs", (text) =>
          text.replace("    42\n", "    41\n"),
        );
        commitAll(fixture.top, "break the answer");
        const replaced = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], env());
        expectStatus(replaced, 1);
        expect(replaced.output).toContain("into an empty database");
        expect(replaced.output).toContain(
          "The earlier baseline and the record of its context are back",
        );
        expect({
          record: readContextRecord(fixture.rust),
          ...baselineCommits(fixture.rust),
        }).toEqual(usable);
        gitIn(fixture.top, ["reset", "-q", "--hard", "HEAD~1"]);

        // A --diff collection whose test fails leaves no record, and the next
        // affected run takes the full suite.
        fixture.edit("rust/crates/app/src/lib.rs", (text) =>
          text.replace("basics::double(3)", "basics::double(4)"),
        );
        commitAll(fixture.top, "break a test");
        const failed = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], env());
        expectStatus(failed, 1);
        expect(failed.output).toContain(
          "rust:coverage-baseline: cargo affected collect failed or was stopped",
        );
        fixture.edit("rust/crates/basics/src/math.rs", (text) => text.replace("x * 2", "x + x"));
        const afterFailure = await runNx(
          fixture.workspace,
          ["run", "basics:test", "--skip-nx-cache"],
          env(),
        );
        expectStatus(afterFailure, 0);
        expect(afterFailure.output).toContain(
          "basics:test: runs the full suite, because the baseline has no record of the context it was collected in",
        );
      } finally {
        rmSync(outside, { force: true });
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 6,
  );

  // @mara verifies REQ-BASELINE
  it(
    "keeps the baseline where cargo-affected ends with an error before it stores anything",
    async () => {
      // cargo-affected cannot read this test's profile, so the test is new in every collection.
      // status and collect --diff each store the second of their selection, after they list the
      // tests. The listing takes longer than a second here, as in a large workspace.
      // Below the top of the repository, a commit without changes needs a full collection instead.
      const fixture = new CollectedFixture("top", {
        "rust/crates/basics/Cargo.toml": (manifest) =>
          `${manifest}\n[[test]]\nname = "unreadable"\nharness = false\n`,
        "rust/crates/basics/tests/unreadable.rs": `fn main() {
    let args: Vec<String> = std::env::args().collect();
    let has = |name: &str| args.iter().any(|arg| arg == name);
    if has("--list") {
        std::thread::sleep(std::time::Duration::from_millis(1100));
        if !has("--ignored") {
            println!("leaves_an_unreadable_profile: test");
        }
    } else if let Some(profile) = std::env::var_os("LLVM_PROFILE_FILE") {
        let folder = std::path::Path::new(&profile).parent().unwrap();
        std::fs::write(folder.join("unreadable.profraw"), "unreadable").unwrap();
    }
}
`,
      });
      const collect = () =>
        runNx(
          fixture.workspace,
          ["run-many", "-t", "coverage-baseline"],
          fixture.workspace.cargo.environment(realEnv()),
        );
      try {
        expectStatus(await collect(), 0);
        const record = readContextRecord(fixture.rust);
        expect("context" in record).toBe(true);

        gitIn(fixture.top, ["commit", "-q", "--allow-empty", "-m", "change no file"]);
        const refused = await collect();
        expectStatus(refused, 1);
        expect(refused.output).toContain("refusing to overwrite stored coverage");
        expect(readContextRecord(fixture.rust)).toEqual(record);
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [fixture.head] });

        // Affected runs go on selecting with the baseline, and the next collection extends it.
        fixture.edit(fixture.path("crates/basics/src/math.rs"), (text) =>
          text.replace("x * 3", "x + x + x"),
        );
        const { counts } = await fixture.run();
        expect(counts).toEqual({ basics: 2, macros: 0, app: 0, runner: 1, consumer: 1 });
        fixture.reset();
        const app = fixture.path("crates/app/src/lib.rs");
        fixture.edit(app, (text) => text.replace("basics::double(3)", "basics::double(1 + 2)"));
        commitAll(fixture.top, "change six");
        const extended = await collect();
        expectStatus(extended, 0);
        expect(extended.output).toContain("with cargo affected collect --diff");
        expect(extended.output).not.toContain("into an empty database");

        // A change to the file that never has coverage needs one full collection, and no more.
        fixture.edit(
          fixture.path("crates/basics/tests/unreadable.rs"),
          (text) => `${text}// changed\n`,
        );
        const changed = commitAll(fixture.top, "change the test without coverage");
        const full = await collect();
        expectStatus(full, 0);
        expect(full.output).toContain(
          "into an empty database with cargo affected collect, because cargo affected collect --diff leaves affected runs taking all tests of app, basics, consumer and runner: crates/basics/tests/unreadable.rs changed, for which the baseline holds no coverage.",
        );
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [changed] });
        gitIn(fixture.top, ["commit", "-q", "--allow-empty", "-m", "change no file again"]);
        const again = await collect();
        expectStatus(again, 1);
        expect(again.output).toContain("and stored nothing");
        expect(again.output).not.toContain("into an empty database");
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [changed] });
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 4,
  );

  // @mara verifies REQ-BASELINE
  // @mara verifies ADR-FULL-BASELINE-COLLECTION
  it.each(["top", "subfolder"] as const)(
    "collects everything where --diff would leave whole crates to affected runs (workspace: %s)",
    async (layout) => {
      const fixture = new CollectedFixture(layout);
      const env = fixture.workspace.cargo.environment(realEnv());
      const app = fixture.path("crates/app/src/lib.rs");
      const collect = async (...args: string[]) => {
        const run = await runNx(
          fixture.workspace,
          ["run-many", "-t", "coverage-baseline", ...args],
          env,
        );
        expectStatus(run, 0);
        return run.output;
      };
      const diff = "with cargo affected collect --diff, because";
      const full = "into an empty database with cargo affected collect, because";
      const leaves = "cargo affected collect --diff leaves affected runs taking all tests of";
      const changeSix = (from: string, to: string) =>
        fixture.edit(app, (text) =>
          text.replace(`basics::double(${from})`, `basics::double(${to})`),
        );
      const run = async () => {
        fixture.edit(fixture.path("crates/basics/src/math.rs"), (text) =>
          text.replace("x * 3", "x + x + x"),
        );
        const { counts } = await fixture.run();
        fixture.reset();
        return counts;
      };
      const selected = { basics: 1, macros: 0, app: 0, runner: 1, consumer: 1 };
      try {
        await collect();

        // Files that no test reads, new tests and changes that coverage narrows need no more.
        fixture.write("notes/README.md", "notes\n");
        fixture.write(
          fixture.path("crates/app/tests/more.rs"),
          "#[test]\nfn more() {\n    assert_eq!(app::answer(), 42);\n}\n",
        );
        changeSix("3", "1 + 2");
        commitAll(fixture.top, "change six and add a test");
        const narrow = await collect();
        expect(narrow).toContain(diff);
        expect(narrow).not.toContain(full);
        // Of the tests collected now, only six_works ran the file, and none ran the edited line, so
        // cargo-affected selects it too.
        expect(await run()).toEqual({ ...selected, app: 1 });

        // Only the older collection lacks this file.
        fixture.edit(fixture.path("crates/app/tests/more.rs"), (text) =>
          text.replace("42", "40 + 2"),
        );
        commitAll(fixture.top, "change the added test");
        const recent = await collect();
        expect(recent).toContain(diff);
        expect(recent).not.toContain(full);
        rmSync(join(fixture.top, fixture.path("crates/app/tests/more.rs")));

        // Without its tests, a deleted file has no coverage left.
        const deleted = commitAll(fixture.top, "delete the test");
        const gone = await collect();
        expect(gone).toContain(
          `${full} ${leaves} app: ${fixture.path("crates/app/tests/more.rs")} changed, for which the baseline holds no coverage.`,
        );
        expect(gone).not.toContain(diff);
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [deleted] });
        expect(await run()).toEqual(selected);

        // cargo-affected leaves metadata tables out of its fingerprint, so it takes the baseline as
        // usable, while every test has the root manifest among its inputs. Cargo sees no comment.
        const editManifest = (line: string) =>
          fixture.edit(fixture.path("Cargo.toml"), (text) =>
            text.replace("affectedTests =", `${line}\naffectedTests =`),
          );
        editManifest("# A comment.");
        expect(await run()).toEqual(selected);
        editManifest("# A comment.");
        changeSix("1 + 2", "1 + 1 + 1");
        commitAll(fixture.top, "comment the manifest");
        const comment = await collect();
        expect(comment).toContain(diff);
        expect(comment).not.toContain(full);
        expect(await run()).toEqual({ ...selected, app: 1 });

        fixture.edit(
          fixture.path("Cargo.toml"),
          (text) => `${text}\n[workspace.metadata.other]\nkey = 1\n`,
        );
        changeSix("1 + 1 + 1", "3");
        commitAll(fixture.top, "change the manifest");
        const kept = await collect("--diffOnly");
        expect(kept).toContain(diff);
        expect(kept).toContain(
          `${leaves} app, basics, consumer, macros and runner: ${fixture.path("Cargo.toml")} changed,`,
        );
        expect(kept).toContain("which the option diffOnly leaves to a run with --fullCollect");
        expect(await run()).toEqual(fullSuite);
        const manifest = await collect();
        expect(manifest).toContain(
          `${full} ${leaves} app, basics, consumer, macros and runner: ${fixture.path("Cargo.toml")} changed, which is no Rust source, and coverage cannot show what reads it.`,
        );
        expect(manifest).not.toContain(diff);
        expect(await run()).toEqual(selected);

        // Whether a new source file gains coverage shows only after the collection.
        fixture.write(fixture.path("crates/app/src/types.rs"), "pub struct Unread(pub i32);\n");
        fixture.edit(app, (text) => `mod types;\npub use types::Unread;\n\n${text}`);
        const types = commitAll(fixture.top, "add a file without code");
        const late = await collect();
        expect(late).toContain(diff);
        expect(late).toContain(
          `${full} ${leaves} app: ${fixture.path("crates/app/src/types.rs")} changed, for which the baseline holds no coverage.`,
        );
        expect(baselineCommits(fixture.rust)).toEqual({ commits: [types] });
        expect(await run()).toEqual(selected);
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 8,
  );

  // cargo-affected puts its selection into the profile `default` alone. A filterset that names
  // binaries would make it drop the coverage of the others.
  // @mara verifies REQ-BASELINE
  it(
    "runs only the planned tests of a --diff collection under a nextest profile with its own default-filter, and keeps the coverage of the others",
    async () => {
      const fixture = new CollectedFixture("subfolder", {
        "rust/.config/nextest.toml": "[profile.ci]\ndefault-filter = 'not test(=prints_four)'\n",
      });
      const env = fixture.workspace.cargo.environment(realEnv({ NEXTEST_PROFILE: "ci" }));
      const collect = async () => {
        const run = await runNx(fixture.workspace, ["run", "rust:coverage-baseline"], env);
        expectStatus(run, 0);
        return run.output;
      };
      try {
        expect(await collect()).toContain("9 tests run: 9 passed, 1 skipped");
        const first = fixture.head;
        fixture.edit("rust/crates/app/src/lib.rs", (text) =>
          text.replace("basics::double(3)", "basics::double(1 + 2)"),
        );
        const second = commitAll(fixture.top, "change six");

        const output = await collect();
        expect(output).toContain("with cargo affected collect --diff, because");
        // A change to the crate root is due for all four tests of app.
        expect(output).toContain("4 tests run: 4 passed, 6 skipped");
        expect(output).not.toContain("pruned");
        expect(output).not.toContain("produced no coverage");
        const { commits } = baselineCommits(fixture.rust) as { commits: string[] };
        expect(new Set(commits)).toEqual(new Set([first, second]));
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT * 4,
  );
});
