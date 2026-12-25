import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CargoPackage } from "../src/cargo/metadata";
import {
  collectionsProblem,
  type CrateSelection,
  filtersetEscape,
  gitChangedFiles,
  gitIgnored,
  parseRawDiff,
  readAffectedReport,
  selectionFiltersets,
  usableCollections,
  type WideningContext,
  type WideningMember,
  widenSelection,
} from "../src/executors/affected";
import { withoutDeletedBinaries } from "../src/executors/affected-run";
import { previousRecordProblem } from "../src/executors/baseline";
import {
  type BaselineContext,
  contextDifferences,
  contextRuntimeCommands,
  contextVariables,
  environmentContext,
  readContextRecord,
  runtimeContext,
  writeContextRecord,
} from "../src/executors/baseline-context";
import { withoutManifestComments } from "../src/executors/manifest-comments";
import { toolchainCommand } from "../src/graph/inputs";
import { hashedModeProblem, printedTestMode, recordSubset } from "../src/executors/test-mode";
import { commitAll, gitIn, initGitRepository, writeBaseline } from "./harness";

// Affected selection and the test mode check
// between hashing and the run, as functions of their inputs: the reports are
// ones that cargo-affected 0.4.1 wrote (data/cargo-affected-reports.json, from
// the experiments of nxr-tabkjx), git runs in throwaway repositories, and no
// other tool is needed.

const reports = JSON.parse(
  readFileSync(join(__dirname, "data", "cargo-affected-reports.json"), "utf8"),
) as Record<string, Record<string, unknown>>;

describe("reading cargo-affected's report", () => {
  it("reads the selection, the changed files and the collections of a real report", () => {
    const read = readAffectedReport({ code: 0 }, JSON.stringify(reports["hit-exact"]), "");
    expect(read).toEqual({
      report: {
        fingerprint: "2ec683aad1075193f6ea0be3897237e9d3d0442032c14e858165d29f850f61fd",
        collectShas: [{ sha: "4d7f4fe350914a22a12c549f135a0742db1885b7", relation: "equal" }],
        changedFiles: [
          {
            path: "core/src/lib.rs",
            trackedByCoverage: true,
            hunkCommits: ["4d7f4fe350914a22a12c549f135a0742db1885b7"],
          },
          { path: "Cargo.lock", trackedByCoverage: false },
        ],
        selected: [
          { binary: "app", name: "tests::q" },
          { binary: "app::it", name: "it_triple" },
          { binary: "core-x", name: "tests::d" },
          { binary: "core-x", name: "tests::t" },
        ],
      },
    });
    const divergent = readAffectedReport(
      { code: 0 },
      JSON.stringify(reports["hit-with-divergence"]),
      "",
    );
    expect("report" in divergent && usableCollections(divergent.report)).toEqual([
      "4d7f4fe350914a22a12c549f135a0742db1885b7",
    ]);
  });

  it("refuses a report unless cargo-affected exited with 0 and the report has schema 1, a hit and a list of tests", () => {
    const report = reports["hit-exact"];
    const problem = (exit: { code: number | null; failure?: string }, value: unknown) =>
      (
        readAffectedReport(
          exit,
          value === undefined ? undefined : JSON.stringify(value),
          "error: could not compile `app`\n",
        ) as { problem?: string }
      ).problem;

    expect(problem({ code: 1 }, report)).toBe(
      "cargo affected status exited with status 1 (error: could not compile `app`)",
    );
    expect(problem({ code: null, failure: "spawn cargo ENOENT" }, report)).toBe(
      "cargo affected status could not run: spawn cargo ENOENT",
    );
    expect(problem({ code: 0 }, undefined)).toBe("cargo affected status wrote no report");
    expect(problem({ code: 0 }, { ...report, schema_version: 2 })).toBe(
      "cargo-affected's report has the schema_version 2, and this version of @convesoft/nx-rust reads only 1",
    );
    for (const status of [
      "miss-no-coverage",
      "miss-no-reachable-sha",
      "forced-all",
      "something-new",
    ]) {
      expect(
        problem({ code: 0 }, { ...report, cache: { ...(report.cache as object), status } }),
      ).toBe(`cargo-affected cannot select with the baseline: its cache status is ${status}`);
    }
    expect(
      problem(
        { code: 0 },
        {
          ...report,
          cache: {
            ...(report.cache as object),
            status: "miss-fingerprint",
            stored_fingerprints: [
              { differing_labels: ["manifest:crates/globset/Cargo.toml", "RUSTFLAGS"] },
            ],
          },
        },
      ),
    ).toBe(
      "cargo-affected cannot select with the baseline: its cache status is miss-fingerprint, which differs from the baseline's in manifest:crates/globset/Cargo.toml and RUSTFLAGS",
    );
    expect(
      problem(
        { code: 0 },
        { ...report, selection: { ...(report.selection as object), selected_tests: null } },
      ),
    ).toBe("cargo-affected's report holds no list of selected tests");
  });

  it("counts a report that rests on a collection the baseline did not hold as changed meanwhile", () => {
    const report = {
      collectShas: [{ sha: "a".repeat(40), relation: "equal" }],
      changedFiles: [],
      selected: [],
    };
    expect(collectionsProblem(report, ["a".repeat(40)])).toBeUndefined();
    expect(collectionsProblem(report, ["b".repeat(40)])).toContain(
      `rests on the collection ${"a".repeat(40)}, which the baseline did not hold when the task started`,
    );
  });
});

describe("widening the selection", () => {
  const member = (name: string, extra: Partial<WideningMember> = {}): WideningMember => ({
    name,
    folder: `rust/crates/${name}`,
    procMacro: false,
    buildScript: [],
    hasBinary: false,
    dependsOn: [],
    linksInTests: extra.dependsOn ?? [],
    ...extra,
  });
  const members = [
    member("core", { buildScript: ["rust/crates/core/build.rs"] }),
    member("gen", { buildScript: ["rust/crates/gen/build/main.rs", "rust/crates/gen/build"] }),
    member("pm", { procMacro: true }),
    member("app", { dependsOn: ["core", "pm"] }),
    member("cli", { hasBinary: true, dependsOn: ["core"] }),
    member("user", { dependsOn: ["cli"] }),
  ];
  // Which crates' test inputs hold a file: its crate and the crates that
  // depend on it, as `^` gives them.
  const dependents: Record<string, string[]> = {
    core: ["core", "app", "cli", "user"],
    gen: ["gen"],
    pm: ["pm", "app"],
    app: ["app"],
    cli: ["cli", "user"],
    user: ["user"],
  };
  const context = (overrides: Partial<WideningContext> = {}): WideningContext => ({
    workspaceFolder: "rust",
    storedPrefix: "",
    members,
    crates: ["core", "gen", "pm", "app", "cli", "user"].map((name) => ({ name, optedOut: false })),
    owners(path) {
      if (path === "rust/rust-toolchain.toml") {
        return ["core", "gen", "pm", "app", "cli", "user"];
      }
      if (path === "shared/schema.sql") {
        return ["app"];
      }
      const crate = /^rust\/crates\/([^/]+)\//.exec(path)?.[1];
      return crate === undefined ? [] : (dependents[crate] ?? []);
    },
    holdsFileBelow: () => false,
    coveredExecutables: new Set(),
    declared: (path) => path === "rust/crates/app/src/schema.rs",
    ...overrides,
  });
  const report = (
    changed: { path: string; tracked: boolean }[],
    selected: [string, string][] = [],
  ) => ({
    collectShas: [],
    changedFiles: changed.map(({ path, tracked }) => ({ path, trackedByCoverage: tracked })),
    selected: selected.map(([binary, name]) => ({ binary, name })),
  });
  /** What each crate runs, as `all`, its tests, or `integration` and its tests. */
  const summary = (result: ReturnType<typeof widenSelection>) =>
    result.kind === "full"
      ? result.reason
      : Object.fromEntries(
          [...result.crates].map(([name, selection]) => [
            name,
            selection.kind === "all"
              ? "all"
              : [
                  ...(selection.integration === undefined ? [] : ["integration"]),
                  ...[...selection.tests].flatMap(([binary, tests]) =>
                    [...tests].map((test) => `${binary} ${test}`),
                  ),
                ],
          ]),
        );

  it("narrows a Rust file with coverage rows to the selected tests of the group's crates", () => {
    const result = widenSelection(
      report(
        [{ path: "crates/core/src/util.rs", tracked: true }],
        [
          ["core", "tests::a"],
          ["app::it", "uses_core"],
          ["elsewhere", "tests::b"],
        ],
      ),
      ["rust/crates/core/src/util.rs"],
      context(),
    );
    expect(summary(result)).toEqual({
      core: ["core tests::a"],
      app: ["app::it uses_core"],
      cli: ["integration"],
      user: "all",
    });
  });

  // @mara verifies ADR-AFFECTED-TESTS-WIDENING
  it("leaves a binary's tests to coverage where the baseline follows it, and only for a file that coverage narrows", () => {
    const covered = context({ coveredExecutables: new Set(["cli"]) });
    const widen = (path: string, tracked: boolean, selected: [string, string][] = []) =>
      summary(
        widenSelection(report([{ path: path.slice(5), tracked }], selected), [path], covered),
      );
    expect(widen("rust/crates/core/src/util.rs", true, [["cli::it", "starts_cli"]])).toEqual({
      cli: ["cli::it starts_cli"],
    });
    expect(widen("rust/crates/cli/src/main.rs", true, [["user", "tests::starts_cli"]])).toEqual({
      user: ["user tests::starts_cli"],
    });
    // Without rows, and for a build script, every test that can start the binary still runs.
    expect(widen("rust/crates/cli/src/new.rs", false)).toEqual({ cli: "all", user: "all" });
    expect(widen("rust/crates/core/build.rs", true)).toEqual({
      core: "all",
      app: "all",
      cli: "all",
      user: "all",
    });
    // A crate that reaches the binary only as a build dependency or through a file input has no rows
    // of the binary's libraries, so it keeps all its tests.
    const unlinked = members.map((entry) =>
      entry.name === "user" ? { ...entry, linksInTests: [] } : entry,
    );
    const viaLibrary = [
      member("mid", { dependsOn: ["cli"] }),
      member("far", { dependsOn: ["mid"] }),
    ];
    const result = (extra: Partial<WideningContext>) =>
      summary(
        widenSelection(
          report([{ path: "crates/core/src/util.rs", tracked: true }]),
          ["rust/crates/core/src/util.rs"],
          { ...covered, ...extra },
        ),
      );
    expect(result({ members: unlinked })).toEqual({ user: "all" });
    expect(
      result({
        members: [...members, ...viaLibrary],
        crates: [{ name: "far", optedOut: false }],
        holdsFileBelow: () => true,
      }),
    ).toEqual({});
    // Another crate's binary, which the baseline does not follow, still widens.
    expect(
      summary(
        widenSelection(
          report([{ path: "crates/core/src/util.rs", tracked: true }]),
          ["rust/crates/core/src/util.rs"],
          context({ coveredExecutables: new Set(["other"]) }),
        ),
      ),
    ).toEqual({ cli: ["integration"], user: "all" });
  });

  // @mara verifies REQ-SELECTION-SAFETY
  // @mara verifies ADR-AFFECTED-TESTS-WIDENING
  it("widens build scripts, proc-macro source, declared files, non-Rust files, files without rows and files outside the workspace folder", () => {
    const widen = (path: string, tracked = true) =>
      summary(
        widenSelection(
          report(path.startsWith("rust/") ? [{ path: path.slice(5), tracked }] : []),
          [path],
          context(),
        ),
      );
    expect(widen("rust/crates/core/build.rs")).toEqual({
      core: "all",
      app: "all",
      cli: "all",
      user: "all",
    });
    expect(widen("rust/crates/gen/build/helpers.rs")).toEqual({ gen: "all" });
    expect(widen("rust/crates/pm/src/lib.rs")).toEqual({ pm: "all", app: "all" });
    expect(widen("rust/crates/app/src/schema.rs")).toEqual({ app: "all" });
    expect(widen("rust/crates/app/tests/data.json")).toEqual({ app: "all" });
    expect(widen("rust/crates/app/src/new.rs", false)).toEqual({ app: "all" });
    expect(widen("shared/schema.sql")).toEqual({ app: "all" });
    expect(widen("rust/rust-toolchain.toml")).toEqual({
      core: "all",
      gen: "all",
      pm: "all",
      app: "all",
      cli: "all",
      user: "all",
    });
    // A file that is an input of no crate adds nothing.
    expect(widen("docs/notes.md")).toEqual({});
  });

  // @mara verifies REQ-SELECTION-SAFETY
  // @mara verifies ADR-AFFECTED-TESTS-WIDENING
  it("runs the full suite for a file that the plugin cannot place", () => {
    expect(
      widenSelection(report([]), ["rust/crates/app/old.txt"], context({ owners: () => undefined })),
    ).toEqual({
      kind: "full",
      reason:
        "@convesoft/nx-rust cannot tell which crates' test inputs hold the changed file rust/crates/app/old.txt",
    });
  });

  it("runs every test of a crate that opts out, and keeps only the group's crates", () => {
    const result = widenSelection(
      report([{ path: "crates/core/src/util.rs", tracked: true }], [["core", "tests::a"]]),
      ["rust/crates/core/src/util.rs"],
      context({
        crates: [
          { name: "core", optedOut: false },
          { name: "pm", optedOut: true },
        ],
      }),
    );
    expect(summary(result)).toEqual({ pm: "all", core: ["core tests::a"] });
  });
});

describe("selected tests whose binary is gone", () => {
  it("are left out, by the IDs that nextest gives each kind of target", () => {
    const target = (name: string, ...kind: string[]) => ({ name, kind });
    const members = [
      {
        name: "my-app",
        targets: [
          target("my_app", "lib"),
          target("data", "test"),
          target("serve", "bin"),
          target("demo", "example"),
          target("speed", "bench"),
          target("build-script-build", "custom-build"),
        ],
      },
      {
        name: "tests-only",
        targets: [target("cli", "test"), target("build-script-build", "custom-build")],
      },
      { name: "macros", targets: [target("macros", "proc-macro")] },
      { name: "odd", targets: [target("odd", "lib", "custom-build")] },
    ] as unknown as CargoPackage[];
    const select = (...binaries: string[]) => binaries.map((binary) => ({ binary, name: "works" }));
    const present = select(
      "my-app",
      "my-app::data",
      "my-app::bin/serve",
      "my-app::example/demo",
      "my-app::bench/speed",
      "tests-only::cli",
      "macros",
      "odd",
      // Nothing is known of this package, so nextest decides.
      "elsewhere::cli",
    );
    const gone = select("my-app::gone", "my-app::bin/data", "tests-only", "tests-only::gone");
    expect(withoutDeletedBinaries([...gone, ...present], members)).toEqual(present);
  });
});

describe("the selection's -E arguments", () => {
  const some = (tests: Record<string, string[]>, integration?: string): CrateSelection => ({
    kind: "some",
    tests: new Map(Object.entries(tests).map(([binary, names]) => [binary, new Set(names)])),
    ...(integration === undefined ? {} : { integration }),
  });

  it("intersects each part with its crates and escapes what the equality matcher needs escaped", () => {
    expect(filtersetEscape("a\\b/c)d,e")).toBe("a\\\\b\\/c\\)d\\,e");
    expect(
      selectionFiltersets(
        new Map<string, CrateSelection>([
          ["rg", some({ "rg::bin/rg": ["t(1)", "t,2"] })],
          ["cli", some({}, "its binary changed")],
          ["old", { kind: "all", reasons: ["opted out"] }],
        ]),
      ),
    ).toEqual([
      "-E",
      "(package(=cli) | package(=old) | package(=rg)) & ((package(=cli) & kind(test)) | (package(=old)) | (binary_id(=rg::bin\\/rg) & (test(=t(1\\)) | test(=t\\,2))))",
    ]);
    expect(selectionFiltersets(new Map([["a", some({})]]))).toEqual([]);
  });

  it("keeps each argument within 64 KiB and names whole binaries above 512 KiB", () => {
    const names = (count: number) =>
      Array.from({ length: count }, (_, index) => `module::a_test_with_a_long_name_${index}`);
    const large = selectionFiltersets(new Map([["a", some({ a: names(3000) })]]));
    const args = large.filter((_, index) => index % 2 === 1);
    expect(args.length).toBeGreaterThan(1);
    expect(args.every((arg) => Buffer.byteLength(arg) <= 64 * 1024)).toBe(true);
    expect(args.join("").match(/test\(=/g)).toHaveLength(3000);

    const huge = selectionFiltersets(
      new Map([["a", some({ a: names(20000), "a::it": names(2) })]]),
    );
    expect(huge).toEqual(["-E", "(package(=a)) & ((binary_id(=a)) | (binary_id(=a::it)))"]);
  });
});

describe("the record of a baseline's context", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "nx-rust-context-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const context = (overrides: Partial<BaselineContext> = {}): BaselineContext => ({
    version: 2,
    cargo: {
      features: [],
      allFeatures: false,
      noDefaultFeatures: false,
      profile: null,
      target: null,
    },
    triple: "host x86_64-unknown-linux-gnu",
    env: { RUSTFLAGS: null },
    runtime: {},
    ...overrides,
  });

  it("is missing until a collection writes it, and reads back what was written", () => {
    expect(readContextRecord(folder)).toEqual({
      problem:
        "the baseline has no record of the context it was collected in (target/affected/nx-rust-context.json), which the collection target writes after a successful collection",
    });
    writeContextRecord(folder, context());
    expect(readContextRecord(folder)).toEqual({ context: context() });
    writeFileSync(join(folder, "target", "affected", "nx-rust-context.json"), '{"version":2}');
    expect(readContextRecord(folder)).toHaveProperty("problem");
    // A record of the first form holds no runtime inputs.
    writeFileSync(
      join(folder, "target", "affected", "nx-rust-context.json"),
      JSON.stringify({ ...context(), version: 1, runtime: undefined }),
    );
    expect(readContextRecord(folder)).toEqual({
      problem:
        "the record of the baseline's context, target/affected/nx-rust-context.json, is of the form of version 1, which holds no runtime inputs; collect the baseline again",
    });
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("compares the output of every runtime input but the test mode's, as Nx runs them", () => {
    const data = join(folder, "data.txt");
    writeFileSync(data, "good\n");
    const testMode = `{ '/usr/bin/node' '/plugin/src/executors/print-test-mode.js' 'rust' 2>/dev/null || od -An -N16 -tx1 /dev/urandom; }; true`;
    const commands = contextRuntimeCommands([`cat ${data}`, testMode, `cat ${data}`]);
    expect(commands).toEqual([`cat ${data}`]);
    const collected = runtimeContext(commands, folder, process.env);
    expect(collected).toEqual({
      runtime: { [`cat ${data}`]: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    const record = context({ runtime: (collected as { runtime: Record<string, string> }).runtime });
    // The same output: no difference, so the group selects.
    const same = runtimeContext(commands, folder, process.env) as {
      runtime: Record<string, string>;
    };
    expect(contextDifferences(record, context({ runtime: same.runtime }))).toEqual([]);
    // Another output, or a command that the record does not hold, differs.
    writeFileSync(data, "bad\n");
    const changed = runtimeContext(commands, folder, process.env) as {
      runtime: Record<string, string>;
    };
    expect(contextDifferences(record, context({ runtime: changed.runtime }))).toEqual([
      `the output of the runtime input \`cat ${data}\``,
    ]);
    expect(
      contextDifferences(context(), context({ runtime: { "echo new": "b".repeat(64) } })),
    ).toEqual(["the output of the runtime input `echo new`"]);
    // A command that fails cannot be compared.
    expect(runtimeContext(["exit 3"], folder, process.env)).toEqual({
      problem:
        "the runtime input `exit 3` exited with status 3, so the plugin cannot compare it with the baseline's",
    });
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("leaves nextest's scheduling variables out of the context unless an input declares them", () => {
    const plugin = toolchainCommand(".", undefined, false, true);
    const declared = 'echo "$NEXTEST_TEST_THREADS"';
    const contextOf = (names: string[], extra: NodeJS.ProcessEnv) => {
      const outer = Object.entries(process.env).filter(([name]) => !name.startsWith("NEXTEST_"));
      const env = { ...Object.fromEntries(outer), ...extra };
      const result = runtimeContext([plugin, declared], folder, env);
      if ("problem" in result) throw new Error(result.problem);
      return context({
        env: environmentContext(contextVariables(names, env), env),
        runtime: result.runtime,
      });
    };
    const collected = contextOf([], {
      NEXTEST_TEST_THREADS: "8",
      NEXTEST_RETRIES: "2",
    });
    const plain = contextOf([], {});
    expect(collected.runtime[plugin]).toBe(plain.runtime[plugin]);
    // A declared command that reads the variable still compares it.
    expect(contextDifferences(collected, plain)).toEqual([
      `the output of the runtime input \`${declared}\``,
    ]);
    // So does a declared environment input.
    const names = ["NEXTEST_TEST_THREADS"];
    expect(
      contextDifferences(
        { ...contextOf(names, { NEXTEST_TEST_THREADS: "8" }), runtime: {} },
        { ...contextOf(names, {}), runtime: {} },
      ),
    ).toEqual(["the variable NEXTEST_TEST_THREADS"]);
    // A declared command that only looks like the plugin's keeps it, too.
    const similar = `${declared}; echo 'print "end of variables"'; true`;
    const hashes = ["4", "8"].map((threads) =>
      runtimeContext([similar], folder, { ...process.env, NEXTEST_TEST_THREADS: threads }),
    );
    expect(hashes[0]).not.toEqual(hashes[1]);
    // The profile's filter decides which tests exist.
    const profile = contextOf([], { NEXTEST_PROFILE: "ci" });
    expect(contextDifferences(plain, profile)).toEqual([
      "the variable NEXTEST_PROFILE",
      `the output of the runtime input \`${plugin}\``,
    ]);
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("lets --diff keep coverage across thread counts, but not across a dropped declaration or an older plugin's record", () => {
    const outer = Object.entries(process.env).filter(([name]) => !name.startsWith("NEXTEST_"));
    const contextWith = (names: string[], threads: string) => {
      const env = { ...Object.fromEntries(outer), NEXTEST_TEST_THREADS: threads };
      return context({ env: environmentContext(contextVariables(names, env), env) });
    };
    const current = contextWith([], "4");
    writeContextRecord(folder, contextWith([], "8"));
    expect(previousRecordProblem(folder, current, false)).toBeUndefined();
    // Dropped from envInputs, or recorded by a version that held every NEXTEST_ variable.
    writeContextRecord(folder, contextWith(["NEXTEST_TEST_THREADS"], "4"));
    expect(previousRecordProblem(folder, current, false)).toContain(
      "the last collection had the variable NEXTEST_TEST_THREADS among its inputs, which this one has not",
    );
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("names each option and variable that differs, an unset variable being a value of its own", () => {
    const env = environmentContext(
      contextVariables(["APP_MODE", "NX_RUST_RUN_ID"], {
        APP_MODE: "a",
        NEXTEST_PROFILE: "ci",
        CARGO_TARGET_DIR: "/t",
      }),
      {
        APP_MODE: "a",
        NEXTEST_PROFILE: "ci",
        CARGO_TARGET_DIR: "/t",
      },
    );
    expect(Object.keys(env)).toEqual(["APP_MODE", "NEXTEST_PROFILE"]);
    expect(Object.values(env).every((value) => /^[0-9a-f]{64}$/.test(value ?? ""))).toBe(true);
    const collected = context({ cargo: { ...context().cargo, features: ["extra"] }, env });
    expect(contextDifferences(collected, collected)).toEqual([]);
    expect(
      contextDifferences(
        collected,
        context({
          triple: "host aarch64-apple-darwin",
          env: { APP_MODE: null },
        }),
      ),
    ).toEqual([
      "--features (extra at the collection, none now)",
      "the target triple (host x86_64-unknown-linux-gnu at the collection, host aarch64-apple-darwin now)",
      "the variables APP_MODE and NEXTEST_PROFILE",
    ]);
    // A variable that the group hashes and the record does not hold differs.
    expect(contextDifferences(context({ env: {} }), context({ env: { APP_MODE: null } }))).toEqual([
      "the variable APP_MODE",
    ]);
  });
});

describe("the changed files as git names them", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-git-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  it("unites the changes against every collection with the untracked files, both paths of a rename and deletions", () => {
    write("rust/a.rs", "a\n");
    write("rust/b.txt", "b\n");
    write("rust/c.rs", "c\n");
    write(".gitignore", "ignored/\n");
    const older = initGitRepository(root);
    write("rust/a.rs", "a2\n");
    const newer = commitAll(root, "a later commit");
    gitIn(root, ["mv", "rust/b.txt", "rust/b2.txt"]);
    rmSync(join(root, "rust/c.rs"));
    write("rust/new.rs", "untracked\n");
    write("ignored/file.txt", "ignored\n");

    const changed = gitChangedFiles(join(root, "rust"), root, [older, newer], process.env);
    const files = ["rust/a.rs", "rust/b.txt", "rust/b2.txt", "rust/c.rs", "rust/new.rs"];
    expect(changed).toEqual({
      top: expect.any(String),
      fromTop: files,
      added: ["rust/b2.txt", "rust/new.rs"],
      files,
    });
    // Against the newer collection alone, the earlier commit is not seen.
    expect(
      (gitChangedFiles(join(root, "rust"), root, [newer], process.env) as { files: string[] })
        .files,
    ).not.toContain("rust/a.rs");
    // Nx's workspace may lie below the top of the git repository.
    expect(
      (
        gitChangedFiles(join(root, "rust"), join(root, "rust"), [older], process.env) as {
          files: string[];
        }
      ).files,
    ).toContain("a.rs");
    expect(gitIgnored(root, ["ignored/file.txt", "rust/a.rs"], process.env)).toEqual([
      "ignored/file.txt",
    ]);
  });

  it("reads a submodule from git's raw output", () => {
    expect(
      parseRawDiff(":160000 160000 abc def M\0vendor/sub\0:100644 100644 abc def M\0a.rs\0"),
    ).toEqual([
      { path: "vendor/sub", submodule: true, added: false },
      { path: "a.rs", submodule: false, added: false },
    ]);
  });
});

describe("comments of the root manifest", () => {
  const manifest = '[workspace]\nmembers = ["crates/*"]\n\n[workspace.metadata.nx]\nlevel = 1\n';
  const commented =
    '# Members.\r\n[workspace]\r\nmembers = ["crates/*"]\n[workspace.metadata.nx]\n\t# A level.\n\nlevel = 1\n';
  const files = ["rust/Cargo.toml", "rust/crates/app/Cargo.toml"];
  let root: string;
  let first: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-manifest-")));
    mkdirSync(join(root, "rust"));
    writeFileSync(join(root, "rust/Cargo.toml"), manifest);
    first = initGitRepository(root);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const kept = (
    text: string | undefined,
    options: { commits?: string[]; upTo?: "HEAD"; member?: string; declared?: boolean } = {},
  ) => {
    const file = join(root, "rust/Cargo.toml");
    if (text === undefined) rmSync(file);
    else writeFileSync(file, text);
    const context = {
      workspaceFolder: "rust",
      members: [{ folder: options.member ?? "rust/crates/app" }],
      declared: () => options.declared === true,
    } as unknown as WideningContext;
    return withoutManifestComments(
      files,
      context,
      {
        cwd: join(root, "rust"),
        commits: options.commits ?? [first],
        upTo: options.upTo ?? "working tree",
      },
      process.env,
    );
  };

  // @mara verifies REQ-SELECTION-SAFETY
  // @mara verifies ADR-MANIFEST-COMMENTS
  it("leaves out the manifest where only comment lines and blank lines changed, but no other manifest", () => {
    expect(kept(commented)).toEqual([files[1]]);
  });

  // @mara verifies REQ-SELECTION-SAFETY
  // @mara verifies ADR-MANIFEST-COMMENTS
  it("keeps the manifest where another line changed or a side cannot be read", () => {
    for (const text of [
      manifest.replace("1", "2"),
      manifest.replace("1", "1.0"),
      manifest.replace("crates/*", "libs/*"),
      manifest.replace("level = 1", "level = 1 # high"),
      undefined,
    ]) {
      expect(kept(text)).toEqual(files);
    }
    expect(kept(commented, { commits: [first, "0".repeat(40)] })).toEqual(files);
  });

  // @mara verifies ADR-MANIFEST-COMMENTS
  it("keeps a manifest with a multi-line string, where a comment line can be data", () => {
    for (const quotes of ['"""', "'''"]) {
      const text = (line: string) => `${manifest}text = ${quotes}\n${line}\n${quotes}\n`;
      writeFileSync(join(root, "rust/Cargo.toml"), text("# one"));
      const quoted = commitAll(root, "add a string");
      expect(kept(text("# two"), { commits: [quoted] })).toEqual(files);
    }
  });

  // @mara verifies REQ-SELECTION-SAFETY
  // @mara verifies ADR-MANIFEST-COMMENTS
  it("keeps the manifest of a package and one that fileInputs declares", () => {
    expect(kept(commented, { member: "rust" })).toEqual(files);
    expect(kept(commented, { declared: true })).toEqual(files);
  });

  // @mara verifies ADR-MANIFEST-COMMENTS
  it("compares every collection, with HEAD alone where asked", () => {
    writeFileSync(join(root, "rust/Cargo.toml"), manifest.replace("1", "2"));
    const second = commitAll(root, "change a value");
    expect(kept(commented, { commits: [first, second] })).toEqual(files);
    expect(kept(commented, { commits: [first], upTo: "HEAD" })).toEqual(files);
    expect(kept(manifest, { commits: [second], upTo: "HEAD" })).toEqual([files[1]]);
  });
});

describe("the test mode between hashing and the run", () => {
  let root: string;
  const commitA = "a".repeat(40);
  const commitB = "b".repeat(40);
  const env = { NX_RUST_TEST_MODE: "affected", NX_RUST_COMMAND_ID: "cmd1-1234" };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-hashed-"));
    mkdirSync(join(root, "rust"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("lets a task select only where every hash of the command printed the mode that the executor reads", () => {
    writeBaseline(join(root, "rust"), [commitA]);
    expect(printedTestMode(env, root, "rust")).toBe(`affected:${commitA}`);
    expect(hashedModeProblem(env, root, "rust", `affected:${commitA}`)).toBeUndefined();
  });

  // @mara verifies REQ-TEST-MODE-KEY
  it("refuses a selection where the baseline changed after hashing", () => {
    writeBaseline(join(root, "rust"), [commitA]);
    printedTestMode(env, root, "rust");
    rmSync(join(root, "rust", "target"), { recursive: true });
    writeBaseline(join(root, "rust"), [commitB]);
    expect(hashedModeProblem(env, root, "rust", `affected:${commitB}`)).toContain(
      `Nx hashed one with affected:${commitA}, while the baseline now gives affected:${commitB} to this task`,
    );
  });

  it("prints a value that is never restored where the command ran a subset in another mode, as for a task that Nx hashes again after its run", () => {
    writeBaseline(join(root, "rust"), [commitA]);
    expect(recordSubset(env, root, "rust", `affected:${commitA}`)).toBe(true);
    expect(printedTestMode(env, root, "rust")).toBe(`affected:${commitA}`);
    expect(printedTestMode({ ...env, NX_RUST_TEST_MODE: "full" }, root, "rust")).toMatch(
      /^unrestorable [0-9a-f]{32}$/,
    );
    rmSync(join(root, "rust", "target"), { recursive: true });
    const after = printedTestMode(env, root, "rust");
    expect(after).toMatch(/^unrestorable /);
    expect(printedTestMode(env, root, "rust")).not.toBe(after);
    // Without a command id, nothing is recorded and the text is printed.
    expect(printedTestMode({ NX_RUST_TEST_MODE: "full" }, root, "rust")).toBe("full");
  });
});
