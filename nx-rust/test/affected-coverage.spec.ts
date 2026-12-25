import { execFileSync } from "node:child_process";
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
import { join } from "node:path";
import {
  commitAll,
  expectStatus,
  gitIn,
  HARNESS_TIMEOUT,
  initGitRepository,
  runNx,
  taskOutput,
} from "./harness";
import { CollectedFixture, describeReal, fullSuite, realEnv } from "./harness/collected-fixture";

// The plugin selects tests and widens the selection against a baseline
// collected by cargo-affected in the affected-tests fixture. The other runs with
// the real cargo-affected are in affected-coverage-baseline.spec.ts and
// affected-coverage-scope.spec.ts, so that CI can run the three on different shards.

describeReal("affected runs against a baseline that cargo-affected collected", () => {
  let fixture: CollectedFixture;

  beforeAll(async () => {
    fixture = new CollectedFixture();
    await fixture.collect();
  }, HARNESS_TIMEOUT * 3);

  afterAll(() => fixture?.remove());

  afterEach(() => fixture.reset());

  // @mara verifies REQ-AFFECTED-TESTS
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

  // @mara verifies REQ-SELECTION-SAFETY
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

describeReal("a collection with skipDependencyCoverage", () => {
  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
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
