import { rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readContextRecord } from "../src/executors/baseline-context";
import { baselineCommits } from "../src/executors/test-mode";
import { commitAll, expectStatus, HARNESS_TIMEOUT, runNx } from "./harness";
import { CollectedFixture, describeReal, fullSuite, realEnv } from "./harness/collected-fixture";

// What a collection with the real cargo-affected covers: the binaries that tests start, and
// everything where --diff would leave whole crates to affected runs.

// Builds of cargo-affected with and without the coverage of started binaries both report 0.4.1, so
// the baseline tells which one ran. CI has the release, which must keep the widening.
describeReal("affected runs with executableCoverage", () => {
  // @mara verifies ADR-AFFECTED-TESTS-WIDENING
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
});
