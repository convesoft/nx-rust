import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  baselineStatusArguments,
  collectArguments,
  collectionChoice,
  collectionLockFile,
  collectionNextestArguments,
  databaseDigest,
  plannedTestFiltersets,
  removeBeforeCollection,
  takeCollectionLock,
  takeoverMarkerFile,
} from "../src/executors/baseline";
import { coveredExecutables } from "../src/executors/executable-coverage";
import { contextRecordFile, readContextRecord } from "../src/executors/baseline-context";
import {
  addCrateRoot,
  affectedReport,
  commitAll,
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  HiddenCargoAffected,
  initGitRepository,
  loadFixtureGraph,
  openBaseline,
  runNx,
  StubCargoAffected,
  taskOutput,
  testEnvironment,
  writeBaseline,
  writeBaselineContext,
} from "./harness";

// The coverage baseline target (REQ-BASELINE): which collection it runs, the order in which it removes
// and writes the database and the context record, and its messages for
// missing tools. A stand-in replays cargo-affected, so that these checks need
// cargo-nextest and no coverage; affected-coverage.spec.ts runs the real
// cargo-affected through the target.

const head = "0123456789abcdef0123456789abcdef01234567";

describe("the collection's commands", () => {
  it("collects the whole workspace without stopping at a failure, with the test runs' cargo arguments", () => {
    const args = collectionNextestArguments(
      { features: ["extra", "more"], noDefaultFeatures: true, profile: "ci" },
      { locked: true, workspaceUnification: false },
    );
    expect(args).toEqual([
      "--workspace",
      "--no-fail-fast",
      "--features",
      "extra,more",
      "--no-default-features",
      "--cargo-profile",
      "ci",
      "--locked",
    ]);
    expect(collectArguments(false, args)).toEqual(["affected", "collect", "--", ...args]);
    expect(collectArguments(true, ["--workspace"])).toEqual([
      "affected",
      "collect",
      "--diff",
      "--",
      "--workspace",
    ]);
    expect(
      baselineStatusArguments("/r.json", ["--workspace", "--no-fail-fast", "--all-features"]),
    ).toEqual([
      "affected",
      "status",
      "--report-json",
      "/r.json",
      "--report-detail",
      "full",
      "--",
      "--workspace",
      "--all-features",
    ]);
    expect(
      collectionNextestArguments(
        { allFeatures: true },
        { locked: false, workspaceUnification: true },
      ),
    ).toEqual([
      "--workspace",
      "--no-fail-fast",
      "--all-features",
      "--config",
      'resolver.feature-unification="workspace"',
      "-Zfeature-unification",
    ]);
  });
});

describe("the filtersets of the planned tests", () => {
  const named = { NEXTEST_PROFILE: "ci" };

  it("names each planned test once under a named nextest profile, without its binary", () => {
    const selected = [
      { binary: "app::data", name: "shared" },
      { binary: "app", name: "tests::works" },
      { binary: "basics", name: "tests::works" },
      { binary: "app", name: "case(1, 2)" },
      { binary: "app::hosts", name: "browser", byRule: true as const },
    ];
    expect(plannedTestFiltersets(selected, named)).toEqual([
      "-E",
      "test(=case(1\\, 2\\)) | test(=shared) | test(=tests::works)",
    ]);
    for (const env of [{}, { NEXTEST_PROFILE: "" }, { NEXTEST_PROFILE: "default" }]) {
      expect(plannedTestFiltersets(selected, env)).toEqual([]);
    }
    expect(plannedTestFiltersets([], named)).toEqual([]);
  });

  it("splits a long selection into arguments that Linux accepts, and gives none for a huge one", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        binary: "app",
        name: `tests::${"x".repeat(80)}${index}`,
      }));
    const args = plannedTestFiltersets(many(2000), named);
    const parts = args.filter((arg) => arg !== "-E");
    expect(parts.length).toBeGreaterThan(1);
    expect(args).toEqual(parts.flatMap((part) => ["-E", part]));
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(64 * 1024);
    expect(parts.join(" | ").split(" | ")).toHaveLength(2000);
    expect(plannedTestFiltersets(many(10_000), named)).toEqual([]);
  });
});

describe("the choice between collect --diff and a full collection", () => {
  const ok = { code: 0 };
  const report = (options: Parameters<typeof affectedReport>[0]) =>
    JSON.stringify(affectedReport(options));

  // @mara verifies REQ-BASELINE
  it("re-collects with --diff where the report shows usable data within the threshold", () => {
    expect(
      collectionChoice(
        ok,
        report({ collect: [{ sha: head }], changed: [], selected: [] }),
        "",
        100,
      ),
    ).toEqual({ kind: "diff", reason: "the baseline holds usable data of HEAD" });
    const behind = report({
      status: "hit-with-divergence",
      collect: [
        { sha: head, relation: "reachable", commitsAhead: 3 },
        { sha: "a".repeat(40), relation: "reachable", commitsAhead: 5 },
        { sha: "b".repeat(40), relation: "missing" },
      ],
      changed: [],
      selected: [],
    });
    expect(collectionChoice(ok, behind, "", 5).kind).toBe("diff");
    expect(collectionChoice(ok, behind, "", 4)).toEqual({
      kind: "full",
      reason:
        "the oldest collection of the baseline is 5 commits behind HEAD, more than fullCollectThreshold (4)",
    });
    expect(collectionChoice(ok, behind, "", 0).kind).toBe("full");
  });

  // @mara verifies REQ-BASELINE
  it("collects everything where the report shows no usable data or cannot be read", () => {
    const choice = (
      exit: Parameters<typeof collectionChoice>[0],
      text: string | undefined,
      stderr = "",
    ) => collectionChoice(exit, text, stderr, 100);
    expect(
      choice(ok, report({ status: "miss-no-coverage", collect: [], changed: [], selected: null })),
    ).toEqual({
      kind: "full",
      reason: "the report shows no usable data: its cache status is miss-no-coverage",
    });
    expect(
      choice(
        ok,
        report({
          status: "miss-fingerprint",
          collect: [],
          changed: [],
          selected: null,
          differingLabels: ["Cargo.lock", "RUSTFLAGS"],
        }),
      ).reason,
    ).toBe(
      "the report shows no usable data: its cache status is miss-fingerprint, which differs from the stored one in Cargo.lock, RUSTFLAGS",
    );
    expect(
      choice(
        ok,
        report({
          status: "miss-no-reachable-sha",
          collect: [{ sha: head, relation: "missing" }],
          changed: [],
          selected: null,
        }),
      ).kind,
    ).toBe("full");
    expect(
      choice(
        ok,
        report({ collect: [{ sha: head, relation: "missing" }], changed: [], selected: [] }),
      ).reason,
    ).toBe("the report shows no usable data: HEAD reaches no collection of the baseline");
    expect(
      choice(
        ok,
        report({
          status: "hit-with-divergence",
          collect: [{ sha: head, relation: "reachable" }],
          changed: [],
          selected: [],
        }),
      ).reason,
    ).toBe("cargo-affected's report names a collection without the commits since it");
    expect(choice({ code: 1 }, undefined, "error: could not compile `basics`\n").reason).toBe(
      "cargo affected status exited with status 1 (error: could not compile `basics`)",
    );
    expect(choice({ code: null, failure: "spawn cargo ENOENT" }, undefined).reason).toBe(
      "cargo affected status could not run (spawn cargo ENOENT)",
    );
    expect(choice(ok, undefined).reason).toBe("cargo affected status wrote no report");
    expect(choice(ok, "{").reason).toBe("cargo-affected's report is no JSON");
    expect(choice(ok, JSON.stringify({ schema_version: 2 })).reason).toBe(
      "cargo-affected's report has the schema_version 2, and this version of @convesoft/nx-rust reads only 1",
    );
  });
});

describe("the files that a collection replaces", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-baseline-files-"));
    for (const file of [
      "coverage.db",
      "coverage.db-wal",
      "coverage.db-shm",
      "nx-rust-context.json",
      "build/debug/marker",
      "profraw-1/x.profraw",
    ]) {
      mkdirSync(join(root, "target", "affected", file, ".."), { recursive: true });
      writeFileSync(join(root, "target", "affected", file), "x");
    }
    mkdirSync(join(root, "target", "debug"), { recursive: true });
    writeFileSync(join(root, "target", "debug", "app"), "x");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const left = () =>
    [
      "target/affected/coverage.db",
      "target/affected/coverage.db-wal",
      "target/affected/coverage.db-shm",
      "target/affected/nx-rust-context.json",
      "target/affected/build/debug/marker",
      "target/affected/profraw-1/x.profraw",
      "target/debug/app",
    ].filter((file) => existsSync(join(root, file)));

  it("removes the record and the database with its -wal and -shm files before a full collection, and nothing else", () => {
    removeBeforeCollection(root, true);
    expect(left()).toEqual([
      "target/affected/build/debug/marker",
      "target/affected/profraw-1/x.profraw",
      "target/debug/app",
    ]);
  });
});

describe("the digest of the stored coverage", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-baseline-digest-"));
    writeBaseline(root, [head]);
    change("INSERT INTO fingerprints VALUES ('fp1', '2026-01-01T00:00:00Z')");
    change("INSERT INTO fingerprint_components VALUES ('fp1', 'rustc', 'a')");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const change = (sql: string) => {
    const connection = openBaseline(root);
    connection.exec(sql);
    connection.close();
  };

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("ignores only the time at which cargo-affected last used a fingerprint", () => {
    const before = databaseDigest(root);
    expect(before).toEqual(expect.any(String));
    change("UPDATE fingerprints SET last_seen = '2026-01-02T00:00:00Z'");
    expect(databaseDigest(root)).toBe(before);

    const digests = [
      "UPDATE test_regions SET line_end = 4 WHERE line_end = 3",
      "UPDATE fingerprint_components SET content_hash = 'b'",
      "UPDATE fingerprints SET fingerprint = 'fp2'",
      "INSERT INTO meta VALUES ('key', 'value')",
      "CREATE TABLE later (last_seen TEXT)",
      "INSERT INTO later VALUES ('2026-01-02T00:00:00Z')",
      "DELETE FROM test_regions",
    ].map((sql) => {
      change(sql);
      return databaseDigest(root);
    });
    expect(new Set([before, ...digests]).size).toBe(digests.length + 1);
  });

  it("gives none for a database that is missing, damaged or not settled", () => {
    const database = join(root, "target", "affected", "coverage.db");
    writeFileSync(`${database}-wal`, "");
    expect(databaseDigest(root)).toBeUndefined();
    rmSync(`${database}-wal`);
    writeFileSync(database, "no database");
    expect(databaseDigest(root)).toBeUndefined();
    rmSync(database);
    expect(databaseDigest(root)).toBeUndefined();
  });
});

describe("the collection lock", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-baseline-lock-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is taken once, refused while a running process holds it, and taken over from a process that ended", () => {
    const lock = takeCollectionLock(root);
    expect("release" in lock).toBe(true);
    expect(takeCollectionLock(root, process.pid + 1)).toEqual({ holder: process.pid });
    if ("release" in lock) {
      lock.release();
    }
    expect(existsSync(join(root, collectionLockFile))).toBe(false);

    // A process that has ended: a child that ran and exited.
    const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    writeFileSync(join(root, collectionLockFile), `${ended.stdout}\n`);
    const taken = takeCollectionLock(root);
    expect("release" in taken).toBe(true);
    expect(readFileSync(join(root, collectionLockFile), "utf8").trim()).toBe(String(process.pid));
    expect(existsSync(join(root, takeoverMarkerFile))).toBe(false);
  });
});

describe("the coverage baseline target in the graph", () => {
  it(
    "exists on the workspace project of a workspace with affectedTests, uncached and with the threshold, and nowhere else",
    async () => {
      const graph = await loadFixtureGraph("affected-tests");
      const target = graph.projects.rust.targets?.["coverage-baseline"];
      expect(target).toMatchObject({
        executor: "@convesoft/nx-rust:lockfile",
        cache: false,
        options: { fullCollectThreshold: 100 },
        configurations: { "all-features": { allFeatures: true } },
      });
      expect(target?.dependsOn ?? []).toEqual([]);
      for (const crate of ["basics", "macros", "app", "runner", "consumer"]) {
        expect(Object.keys(graph.projects[crate].targets ?? {})).not.toContain("coverage-baseline");
      }

      const without = await loadFixtureGraph("affected-tests", {
        files: {
          "rust/Cargo.toml": (text) => text.replace("affectedTests = true\n", ""),
        },
      });
      expect(Object.keys(without.projects.rust.targets ?? {})).not.toContain("coverage-baseline");
    },
    HARNESS_TIMEOUT,
  );
});

/** Whether cargo finds `cargo nextest` with the tests' environment. */
function nextestInstalled(): boolean {
  return (
    spawnSync("cargo", ["nextest", "--version"], { env: testEnvironment(), stdio: "ignore" })
      .status === 0
  );
}

const withNextest = nextestInstalled();
const describeWithNextest = withNextest ? describe : describe.skip;

/**
 * A copy of `affected-tests` in a git repository, with a stand-in
 * cargo-affected and stand-ins of llvm-cov and llvm-profdata on `PATH`, so
 * that the target finds every tool whatever the machine has.
 */
class BaselineFixture {
  readonly workspace: FixtureWorkspace;
  readonly stub = new StubCargoAffected();
  readonly rust: string;
  readonly head: string;
  /** A database with coverage of `HEAD`, which the stand-in's collect writes. */
  readonly collectedDb: string;

  constructor() {
    this.workspace = FixtureWorkspace.create("affected-tests");
    this.rust = join(this.workspace.root, "rust");
    execFileSync("cargo", ["metadata", "--format-version", "1", "--offline"], {
      cwd: this.rust,
      env: testEnvironment(),
      stdio: "ignore",
    });
    this.head = initGitRepository(this.workspace.root);
    for (const tool of ["llvm-cov", "llvm-profdata"]) {
      writeFileSync(join(this.stub.folder, tool), "#!/bin/sh\nexit 0\n");
      chmodSync(join(this.stub.folder, tool), 0o755);
    }
    const template = join(this.stub.folder, "template");
    writeBaseline(template, [this.head]);
    this.collectedDb = join(template, "target", "affected", "coverage.db");
  }

  /** The environment of an Nx command, with the stand-ins on `PATH`. */
  env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const base = testEnvironment(extra);
    return this.workspace.cargo.environment({
      ...base,
      ...this.stub.env(),
      NX_RUST_STUB_COLLECT_DB: this.collectedDb,
      ...Object.fromEntries(
        Object.entries(extra).filter(([name]) => name.startsWith("NX_RUST_STUB_")),
      ),
      PATH: [this.stub.folder, base.PATH].filter(Boolean).join(delimiter),
    });
  }

  /** The baseline and record of an earlier collection at `HEAD`, in the environment `env`. */
  async earlierBaseline(
    env: NodeJS.ProcessEnv = this.env(),
    options: Parameters<typeof writeBaselineContext>[3] = {},
  ): Promise<void> {
    writeBaseline(this.rust, [this.head]);
    await writeBaselineContext(this.workspace, this.rust, env, options);
  }

  /** Has the next `status` give a report on `HEAD` with this cache status. */
  report(status = "hit-exact", commitsAhead?: number): void {
    this.stub.writeReport(
      affectedReport({
        status,
        collect: status.startsWith("miss")
          ? []
          : [
              commitsAhead === undefined
                ? { sha: this.head }
                : { sha: this.head, relation: "reachable", commitsAhead },
            ],
        changed: [],
        selected: status.startsWith("miss") ? null : [],
      }),
    );
  }

  async collect(args: string[] = [], env: NodeJS.ProcessEnv = this.env()) {
    return runNx(this.workspace, ["run", "rust:coverage-baseline", ...args], env);
  }

  record() {
    return readContextRecord(this.rust);
  }

  exists(file: string): boolean {
    return existsSync(join(this.rust, file));
  }

  remove(): void {
    this.stub.remove();
    this.workspace.remove();
  }
}

describeWithNextest("the coverage baseline target with a stand-in for cargo-affected", () => {
  let fixture: BaselineFixture;

  beforeEach(() => {
    fixture = new BaselineFixture();
  });

  afterEach(() => fixture.remove());

  it(
    "collects everything into an empty database where there is no record, without asking status, with git's diff.relative, and writes the record of the test tasks' context",
    async () => {
      fixture.report("miss-no-coverage");
      const run = await fixture.collect();
      expectStatus(run, 0);
      expect(run.output).toContain(
        "rust:coverage-baseline: collects the coverage of every test into an empty database with cargo affected collect, because the baseline has no record of the context of its last collection, as on the first run or after a collection that failed or was stopped, so the coverage it holds cannot be kept.",
      );
      expect(fixture.stub.calls().map((args) => args.slice(0, 2))).toEqual([
        ["affected", "collect"],
      ]);
      const [collection] = fixture.stub.collections();
      expect(collection.args).toEqual([
        "affected",
        "collect",
        "--",
        "--workspace",
        "--no-fail-fast",
      ]);
      expect(collection.env).toMatchObject({
        GIT_CONFIG_KEY_0: "diff.relative",
        GIT_CONFIG_VALUE_0: "true",
      });
      expect(collection.env.CARGO_BUILD_BUILD_DIR).toBeUndefined();
      expect(collection.present).toEqual([]);
      // The record holds what the test tasks' executor compares: the same as
      // the harness computes with the plugin's functions for these tasks.
      const record = fixture.record();
      const expected = mkdtempSync(join(tmpdir(), "nx-rust-expected-record-"));
      try {
        await writeBaselineContext(fixture.workspace, expected, fixture.env());
        expect(record).toEqual(readContextRecord(expected));
      } finally {
        rmSync(expected, { recursive: true, force: true });
      }
      expect(run.output).toContain("rust/target/affected/nx-rust-context.json records the context");
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "re-collects with --diff over a usable baseline, keeping its database, and passes the target's feature options",
    async () => {
      await fixture.earlierBaseline(fixture.env(), { cargo: { features: ["extra"] } });
      fixture.report("hit-with-divergence", 2);
      const run = await fixture.collect(["--features=extra"]);
      expectStatus(run, 0);
      expect(run.output).toContain(
        "re-collects the coverage of the affected and new tests with cargo affected collect --diff, because the baseline holds usable data, whose oldest collection is 2 commits behind HEAD, within fullCollectThreshold (100).",
      );
      expect(fixture.stub.calls()[0]).toEqual([
        "affected",
        "status",
        "--report-json",
        expect.any(String),
        "--report-detail",
        "full",
        "--",
        "--workspace",
        "--features",
        "extra",
      ]);
      const [collection] = fixture.stub.collections();
      expect(collection.args).toEqual([
        "affected",
        "collect",
        "--diff",
        "--",
        "--workspace",
        "--no-fail-fast",
        "--features",
        "extra",
      ]);
      // The record was removed before, the database kept.
      expect(collection.present).toEqual(["coverage.db"]);
      const record = fixture.record();
      expect("context" in record && record.context.cargo.features).toEqual(["extra"]);
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "runs --diff only over a record equal to the collection's context, and otherwise collects everything and says why, or with diffOnly nothing",
    async () => {
      const recordFile = join(fixture.rust, contextRecordFile);
      const cases: [string, () => Promise<void>, string][] = [
        [
          "missing",
          async () => {
            writeBaseline(fixture.rust, [fixture.head]);
          },
          "because the baseline has no record of the context of its last collection, as on the first run or after a collection that failed or was stopped, so the coverage it holds cannot be kept.",
        ],
        [
          "unreadable",
          async () => {
            writeBaseline(fixture.rust, [fixture.head]);
            writeFileSync(recordFile, "{");
          },
          "because the record of the baseline's context, target/affected/nx-rust-context.json, is no JSON, so the coverage it holds cannot be kept.",
        ],
        [
          "of version 1",
          async () => {
            await fixture.earlierBaseline();
            const record = JSON.parse(readFileSync(recordFile, "utf8"));
            writeFileSync(
              recordFile,
              JSON.stringify({ ...record, version: 1, runtime: undefined }),
            );
          },
          "because the record of the baseline's context, target/affected/nx-rust-context.json, is of the form of version 1, which holds no runtime inputs, so the coverage it holds cannot be kept.",
        ],
        [
          "different",
          async () => {
            await fixture.earlierBaseline(fixture.env(), { cargo: { features: ["extra"] } });
          },
          "because the last collection ran in another context, so the coverage it holds cannot be kept: --features (extra at the collection, none now) differs.",
        ],
        [
          "holding an input that this collection has not",
          async () => {
            await fixture.earlierBaseline();
            const record = JSON.parse(readFileSync(recordFile, "utf8"));
            record.runtime["echo gone"] = "0".repeat(64);
            writeFileSync(recordFile, JSON.stringify(record));
          },
          "because the last collection ran in another context, so the coverage it holds cannot be kept: the last collection had the runtime input `echo gone` among its inputs, which this one has not.",
        ],
      ];
      fixture.report("hit-exact");
      for (const [name, prepare, reason] of cases) {
        rmSync(join(fixture.rust, "target"), { recursive: true, force: true });
        await prepare();
        const before = existsSync(recordFile) ? readFileSync(recordFile, "utf8") : undefined;
        const calls = fixture.stub.calls().length;
        const skipped = await fixture.collect(["--diffOnly"]);
        expectStatus(skipped, 0, name);
        expect(skipped.output).toContain(
          `rust:coverage-baseline: collects nothing, ${reason.replace(/\.$/, "")}, which needs a full collection`,
        );
        expect({
          name,
          record: existsSync(recordFile) ? readFileSync(recordFile, "utf8") : undefined,
        }).toEqual({ name, record: before });
        expect(fixture.exists("target/affected/coverage.db")).toBe(true);
        expect(fixture.stub.calls().length).toBe(calls);

        const full = await fixture.collect();
        expectStatus(full, 0, name);
        expect(full.output).toContain(
          `rust:coverage-baseline: collects the coverage of every test into an empty database with cargo affected collect, ${reason}`,
        );
        expect(
          fixture.stub
            .calls()
            .slice(calls)
            .map((args) => args[1]),
        ).toEqual(["collect"]);
        expect(fixture.stub.collections().at(-1)?.present).toEqual([]);
        expect("context" in fixture.record()).toBe(true);
      }

      // An equal record, which the last run wrote, lets --diff run.
      const equal = await fixture.collect();
      expect(equal.output).toContain(
        "cargo affected collect --diff, because the baseline holds usable data of HEAD.",
      );
      expect(fixture.stub.collections().at(-1)?.present).toEqual(["coverage.db"]);
    },
    HARNESS_TIMEOUT * 4,
  );

  // @mara verifies ADR-AFFECTED-TESTS-WIDENING
  it(
    "with executableCoverage records the crates whose started binaries the baseline shows, and keeps to those of the last full collection",
    async () => {
      const template = join(fixture.stub.folder, "template");
      const executables = () => {
        const record = fixture.record();
        return "context" in record ? record.context.executables : record.problem;
      };
      const warning =
        "the baseline does not show for runner that coverage follows each started binary";
      fixture.report("hit-exact");

      // Builds that follow a started binary file paths from the top of the git repository.
      rmSync(template, { recursive: true });
      writeBaseline(template, [fixture.head], "rust/");
      // The unit tests of the binary itself hold its crate root without starting it.
      addCrateRoot(
        template,
        fixture.head,
        { binary: "runner::bin/runner", name: "tests::own" },
        "rust/crates/runner/src/main.rs",
      );
      const unseen = await fixture.collect(["--executableCoverage"]);
      expectStatus(unseen, 0);
      expect(unseen.output).toContain(warning);
      expect(executables()).toEqual([]);

      // --diff keeps rows that were collected without following the binary.
      addCrateRoot(
        template,
        fixture.head,
        { binary: "runner::cli", name: "prints_four" },
        "rust/crates/runner/src/main.rs",
      );
      const diff = await fixture.collect(["--executableCoverage"]);
      expect(fixture.stub.collections().at(-1)?.args).toContain("--diff");
      expect(diff.output).toContain(warning);
      expect(executables()).toEqual([]);

      const full = await fixture.collect(["--executableCoverage", "--fullCollect"]);
      expect(full.output).not.toContain(warning);
      expect(executables()).toEqual(["runner"]);
      await fixture.collect(["--executableCoverage"]);
      expect(fixture.stub.collections().at(-1)?.args).toContain("--diff");
      expect(executables()).toEqual(["runner"]);

      // Another build of cargo-affected, whatever its version, collects everything.
      appendFileSync(join(fixture.stub.folder, "cargo-affected"), "// another build\n");
      const other = await fixture.collect(["--executableCoverage"]);
      expect(other.output).toContain(
        "because another cargo-affected executable ran the last collection",
      );
      expect(executables()).toEqual(["runner"]);

      // Without the option the record states nothing, and turning it on again collects everything.
      await fixture.collect();
      expect(executables()).toBeUndefined();
      const again = await fixture.collect(["--executableCoverage"]);
      expect(again.output).toContain(
        "because the last collection ran without the option executableCoverage, so the coverage it holds cannot be kept.",
      );
      expect(executables()).toEqual(["runner"]);
    },
    HARNESS_TIMEOUT * 4,
  );

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it(
    "collects everything where another build of cargo-affected would file its paths from another folder",
    async () => {
      const source = "crates/basics/src/math.rs";
      const file = join(fixture.rust, source);
      writeFileSync(file, readFileSync(file, "utf8").replace("x * 3", "x + x + x"));
      const collect = async (path: string) => {
        fixture.stub.writeReport(
          affectedReport({
            collect: [{ sha: fixture.head }],
            changed: [{ path, tracked: false }],
            selected: [],
          }),
        );
        const run = await fixture.collect();
        expectStatus(run, 0);
        return {
          output: run.output,
          diff: fixture.stub.collections().at(-1)?.args.includes("--diff"),
        };
      };
      await fixture.earlierBaseline();
      expect(await collect(source)).toMatchObject({ diff: true });
      expect(await collect(`rust/${source}`)).toEqual({
        diff: false,
        output: expect.stringContaining(
          "because cargo-affected names files relative to the top of the git repository, and the baseline relative to the Cargo workspace, as after a change to another build of cargo-affected, so the coverage it holds cannot be kept.",
        ),
      });

      // A baseline that holds both, as --diff outside the plugin can leave it.
      addCrateRoot(
        fixture.rust,
        fixture.head,
        { binary: "app", name: "new" },
        "rust/crates/app/src/lib.rs",
      );
      expect(await collect(source)).toEqual({
        diff: false,
        output: expect.stringContaining(
          "because the coverage baseline holds paths relative to the Cargo workspace and paths relative to the top of the git repository",
        ),
      });
    },
    HARNESS_TIMEOUT * 3,
  );

  it(
    "with executableCoverage takes no proof from a binary that shares its crate root, or for a crate with another unproven binary",
    async () => {
      const template = join(fixture.stub.folder, "template");
      const manifest = join(fixture.rust, "crates/runner/Cargo.toml");
      const original = readFileSync(manifest, "utf8");
      const env = fixture.workspace.cargo.environment(fixture.env());
      addCrateRoot(
        template,
        fixture.head,
        { binary: "runner::cli", name: "prints_four" },
        "rust/crates/runner/src/main.rs",
      );
      mkdirSync(join(fixture.rust, "target", "affected"), { recursive: true });
      copyFileSync(fixture.collectedDb, join(fixture.rust, "target", "affected", "coverage.db"));
      expect(coveredExecutables(fixture.rust, env)).toEqual({ crates: ["runner"], missing: [] });
      for (const path of ["src/main.rs", "src/other.rs"]) {
        writeFileSync(join(fixture.rust, "crates/runner/src/other.rs"), "fn main() {}\n");
        writeFileSync(
          manifest,
          `${original}\n[[bin]]\nname = "runner"\npath = "src/main.rs"\n\n[[bin]]\nname = "other"\npath = "${path}"\n`,
        );
        expect(coveredExecutables(fixture.rust, env)).toEqual({ crates: [], missing: ["runner"] });
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "with skipDependencyCoverage uses its own build directory and keeps the record of a run without the wrapper, or refuses a wrapper it cannot name",
    async () => {
      fixture.report("hit-exact");
      const args = ["--skipDependencyCoverage", "--separateBuildDir"];
      expectStatus(await fixture.collect(args), 0);
      expect(fixture.stub.collections().at(-1)?.env.CARGO_BUILD_BUILD_DIR).toMatch(
        /target\/affected\/build-local$/,
      );
      const record = fixture.record();
      const expected = mkdtempSync(join(tmpdir(), "nx-rust-expected-record-"));
      try {
        await writeBaselineContext(fixture.workspace, expected, fixture.env());
        const plain = readContextRecord(expected);
        if ("problem" in plain) throw new Error(plain.problem);
        expect(record).toEqual({ context: { ...plain.context, skipDependencyCoverage: true } });
      } finally {
        rmSync(expected, { recursive: true, force: true });
      }

      const recordFile = join(fixture.rust, contextRecordFile);
      const before = readFileSync(recordFile, "utf8");
      const collections = fixture.stub.collections().length;
      const back = await fixture.collect(["--diffOnly"]);
      expect(back.output).toContain(
        "collects nothing, because the last collection ran with the option skipDependencyCoverage",
      );

      mkdirSync(join(fixture.rust, ".cargo"), { recursive: true });
      writeFileSync(join(fixture.rust, ".cargo", "config.toml"), 'include = ["more.toml"]\n');
      writeFileSync(join(fixture.rust, ".cargo", "more.toml"), '[build]\nrustc-wrapper = "env"\n');
      const refused = await fixture.collect(args, {
        ...fixture.env(),
        RUSTC_WRAPPER: undefined,
      });
      expectStatus(refused, 1);
      expect(refused.output).toContain(
        "skipDependencyCoverage sets a rustc wrapper for the collection, which has to run the one that the repository uses, but Cargo versions differ",
      );
      expect(readFileSync(recordFile, "utf8")).toBe(before);
      expect(fixture.stub.collections().length).toBe(collections);
    },
    HARNESS_TIMEOUT * 3,
  );

  for (const kind of ["full", "--diff"] as const) {
    it(
      `leaves no record after a ${kind} collection whose test fails, and the next affected run takes the full suite and says that the record is missing`,
      async () => {
        // The baseline and record of a collection without the feature; the
        // full collection with it, which the other record asks for, stores
        // coverage and then fails, and so does a --diff in the same context.
        await fixture.earlierBaseline();
        fixture.report("hit-exact");
        const env = fixture.env({ NX_RUST_STUB_COLLECT_STATUS: "100" });
        const run = await fixture.collect(kind === "full" ? ["--features=extra"] : [], env);
        expect(fixture.stub.collections()[0].args.includes("--diff")).toBe(kind === "--diff");
        expectStatus(run, 1);
        expect(run.output).toContain(
          "rust:coverage-baseline: cargo affected collect failed or was stopped, as its output above says, so the baseline has no record of its context",
        );
        expect(fixture.exists(contextRecordFile)).toBe(false);
        expect(fixture.exists("target/affected/coverage.db")).toBe(true);

        fixture.report("hit-exact");
        const tests = await runNx(
          fixture.workspace,
          ["run", "basics:test", "--skip-nx-cache"],
          fixture.env(),
        );
        expectStatus(tests, 0);
        expect(taskOutput(tests.output, "basics:test")).toContain(
          "basics:test: runs the full suite, because the baseline has no record of the context it was collected in",
        );
      },
      HARNESS_TIMEOUT * 2,
    );
  }

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it(
    "keeps the record after an error of cargo-affected only where --diff left the database as it was",
    async () => {
      const recordFile = join(fixture.rust, contextRecordFile);
      const kept = "The baseline and the record of its context stay as they were";
      fixture.report("hit-exact");
      const attempt = async (args: string[], env: Record<string, string>) => {
        await fixture.earlierBaseline();
        const before = readFileSync(recordFile, "utf8");
        const run = await fixture.collect(args, fixture.env(env));
        expectStatus(run, 1);
        return { run, before };
      };

      const nothing = { NX_RUST_STUB_COLLECT_STATUS: "1", NX_RUST_STUB_COLLECT_DB: "" };
      const refused = await attempt([], nothing);
      expect(fixture.stub.collections().at(-1)?.args).toContain("--diff");
      expect(fixture.stub.collections().at(-1)?.present).toEqual(["coverage.db"]);
      expect(refused.run.output).toContain(kept);
      expect(readFileSync(recordFile, "utf8")).toBe(refused.before);

      const other = join(fixture.stub.folder, "other");
      writeBaseline(other, [fixture.head, head]);
      const lost: [string, string[], Record<string, string>][] = [
        [
          "changed database",
          [],
          { ...nothing, NX_RUST_STUB_COLLECT_DB: join(other, "target/affected/coverage.db") },
        ],
        ["failing test", [], { ...nothing, NX_RUST_STUB_COLLECT_STATUS: "100" }],
        ["full collection", ["--fullCollect"], nothing],
      ];
      for (const [name, args, env] of lost) {
        const { run } = await attempt(args, env);
        expect(run.output).not.toContain(kept);
        expect({ name, record: existsSync(recordFile) }).toEqual({ name, record: false });
      }
    },
    HARNESS_TIMEOUT * 4,
  );

  // @mara verifies ADR-FULL-BASELINE-COLLECTION
  it(
    "collects everything after a --diff that stored nothing for a new file, keeps the baseline where that fails, and leaves out crates and files that it would not help",
    async () => {
      const file = "crates/app/src/unread.rs";
      const test = { binary: "app", name: "tests::six_works" };
      const collected = fixture.head;
      addCrateRoot(join(fixture.stub.folder, "template"), collected, test, "crates/app/src/lib.rs");
      const prepare = async () => {
        removeBeforeCollection(fixture.rust, true);
        writeBaseline(fixture.rust, [collected]);
        addCrateRoot(fixture.rust, collected, test, "crates/app/src/lib.rs");
        await writeBaselineContext(fixture.workspace, fixture.rust, fixture.env());
        const changed = [{ path: file, tracked: false }];
        fixture.stub.writeReport(
          affectedReport({
            collect: [{ sha: collected, relation: "reachable", commitsAhead: 1 }],
            changed,
            selected: [],
          }),
        );
      };
      const attempt = async (env: Record<string, string>) => {
        const from = fixture.stub.collections().length;
        const run = await fixture.collect([], fixture.env(env));
        const kinds = fixture.stub
          .collections()
          .slice(from)
          .map(({ args }) => (args.includes("--diff") ? "diff" : "full"));
        return { run, kinds };
      };
      const nothing = { NX_RUST_STUB_COLLECT_STATUS: "1", NX_RUST_STUB_COLLECT_DB: "" };
      const reason = `leaves affected runs taking all tests of app: rust/${file} changed, for which the baseline holds no coverage.`;

      // A full collection would refuse this working tree too.
      writeFileSync(join(fixture.rust, file), "pub struct Unread;\n");
      await prepare();
      const uncommitted = await attempt(nothing);
      expect(uncommitted.kinds).toEqual(["diff"]);
      expect(uncommitted.run.output).toContain("and stored nothing");

      commitAll(fixture.workspace.root, "add a file");
      const before = databaseDigest(fixture.rust);
      const record = fixture.record();
      const failed = await attempt(nothing);
      expectStatus(failed.run, 1);
      expect(failed.kinds).toEqual(["diff", "full"]);
      expect(failed.run.output).toContain(reason);
      expect(failed.run.output).toContain(
        "The earlier baseline and the record of its context are back",
      );
      expect(failed.run.output).not.toContain("and stored nothing");
      // The full collection found an empty database.
      expect(fixture.stub.collections().at(-1)?.present).toEqual([]);
      expect(databaseDigest(fixture.rust)).toBe(before);
      expect(fixture.record()).toEqual(record);
      expect(fixture.exists("target/affected/coverage.db.previous")).toBe(false);

      const collects = await attempt({});
      expectStatus(collects.run, 0);
      expect(collects.run.output).toContain(reason);
      expect(collects.kinds).toEqual(["diff", "full"]);
      expect("context" in fixture.record()).toBe(true);
      expect(fixture.exists("target/affected/coverage.db.previous")).toBe(false);

      // Rows of a commit that the repository does not hold count for nothing, and neither does a
      // file that a test left behind.
      await prepare();
      const rows = openBaseline(fixture.rust);
      rows
        .prepare("INSERT INTO test_regions VALUES ('app', 'tests::gone', ?, 1, 2, 'fp1', ?)")
        .run(file, head);
      // So do those of another environment.
      rows
        .prepare("INSERT INTO test_regions VALUES ('app', 'tests::other', ?, 1, 2, 'fp2', ?)")
        .run(file, collected);
      rows.close();
      const generated = join(fixture.rust, "crates/app/generated.txt");
      const missing = await attempt({
        NX_RUST_STUB_COLLECT_DB: "",
        NX_RUST_STUB_COLLECT_WRITE: generated,
      });
      expect(missing.run.output).toContain(reason);
      expect(missing.kinds).toEqual(["diff", "full"]);
      rmSync(generated);

      // Rows in a -wal file cannot be checked, or saved with coverage.db.
      await prepare();
      const wal = join(fixture.rust, "target/affected/coverage.db-wal");
      const unsettled = await attempt({
        NX_RUST_STUB_COLLECT_DB: "",
        NX_RUST_STUB_COLLECT_WRITE: wal,
      });
      expectStatus(unsettled.run, 1);
      expect(unsettled.run.output).toContain(
        "another process has rust/target/affected/coverage.db open",
      );
      expect(unsettled.run.output).not.toContain("is up to date");
      expect(unsettled.kinds).toEqual(["diff"]);
      // status settles a -wal file unless its process still runs.
      const digest = readFileSync(join(fixture.rust, "target/affected/coverage.db"));
      const open = await attempt({});
      expectStatus(open.run, 1);
      expect(open.run.output).toContain("so no collection started");
      expect(open.kinds).toEqual([]);
      expect(readFileSync(join(fixture.rust, "target/affected/coverage.db"))).toEqual(digest);

      // Its tests all run whatever the baseline holds.
      appendFileSync(
        join(fixture.rust, "crates/app/Cargo.toml"),
        "\n[package.metadata.nx.targets.test.options]\naffectedTests = false\n",
      );
      commitAll(fixture.workspace.root, "opt out");
      await prepare();
      fixture.stub.writeReport(
        affectedReport({
          collect: [{ sha: collected, relation: "reachable", commitsAhead: 2 }],
          changed: [
            { path: file, tracked: false },
            { path: "crates/app/Cargo.toml", tracked: false },
          ],
          selected: [],
        }),
      );
      const optedOut = await attempt(nothing);
      expect(optedOut.kinds).toEqual(["diff"]);
    },
    HARNESS_TIMEOUT * 4,
  );
});

describeWithNextest("the coverage baseline target without its tools", () => {
  let fixture: BaselineFixture;

  beforeEach(() => {
    fixture = new BaselineFixture();
  });

  afterEach(() => fixture.remove());

  it(
    "fails with a message that names cargo-affected, and what to do, where it is missing",
    async () => {
      const hidden = new HiddenCargoAffected();
      try {
        const env = hidden.env(fixture.env());
        const run = await fixture.collect([], env);
        expectStatus(run, 1);
        expect(run.output).toContain(
          "rust:coverage-baseline: cargo-affected is not installed, but the coverage-baseline target of the Cargo workspace in rust needs it. Install it as https://github.com/max-sixty/cargo-affected describes.",
        );
      } finally {
        hidden.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails with a message that names cargo-nextest where it is missing",
    async () => {
      const hidden = new HiddenCargoAffected(["cargo-nextest"]);
      try {
        const run = await fixture.collect([], hidden.env(fixture.env()));
        expectStatus(run, 1);
        expect(run.output).toContain(
          "rust:coverage-baseline: cargo-nextest is not installed, but the coverage collection of the coverage-baseline target of the Cargo workspace in rust needs it. Install it as https://nexte.st/docs/installation/ describes.",
        );
        expect(fixture.stub.calls()).toEqual([]);
      } finally {
        hidden.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails with a message that names the llvm-tools component where llvm-cov and llvm-profdata are missing",
    async () => {
      // A rustc that names an empty sysroot, and a PATH without the tools.
      const folder = mkdtempSync(join(tmpdir(), "nx-rust-no-llvm-"));
      try {
        const real = execFileSync("sh", ["-c", "command -v rustc"], {
          env: testEnvironment(),
          encoding: "utf8",
        }).trim();
        mkdirSync(join(folder, "sysroot"));
        writeFileSync(
          join(folder, "rustc"),
          `#!/bin/sh\nif [ "$1" = "--print" ] && [ "$2" = "sysroot" ]; then echo ${folder}/sysroot; exit 0; fi\nexec ${real} "$@"\n`,
        );
        chmodSync(join(folder, "rustc"), 0o755);
        rmSync(join(fixture.stub.folder, "llvm-cov"));
        rmSync(join(fixture.stub.folder, "llvm-profdata"));
        const env = fixture.env();
        const path = (env.PATH ?? "")
          .split(delimiter)
          .filter(
            (entry) =>
              !existsSync(join(entry, "llvm-cov")) && !existsSync(join(entry, "llvm-profdata")),
          );
        const run = await fixture.collect([], { ...env, PATH: [folder, ...path].join(delimiter) });
        expectStatus(run, 1);
        expect(run.output).toContain(
          "rust:coverage-baseline: The llvm-tools component (llvm-cov and llvm-profdata) is not installed, but the coverage collection of the coverage-baseline target of the Cargo workspace in rust needs it. Install it with `rustup component add llvm-tools`",
        );
        expect(fixture.stub.calls()).toEqual([]);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT,
  );
});
