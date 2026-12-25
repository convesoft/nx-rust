import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readContextRecord } from "../src/executors/baseline-context";
import { baselineCommits } from "../src/executors/test-mode";
import { commitAll, expectStatus, gitIn, HARNESS_TIMEOUT, runNx, taskOutput } from "./harness";
import { CollectedFixture, describeReal, fullSuite, realEnv } from "./harness/collected-fixture";

// The coverage baseline target with the real cargo-affected: the context that a baseline stands
// for, and what a failed or partial collection keeps.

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
