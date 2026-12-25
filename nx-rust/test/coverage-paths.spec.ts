import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitChangedFiles } from "../src/executors/affected";
import {
  type CoveragePaths,
  coveragePaths,
  diffPathsProblem,
  reportedPathsProblem,
  targetRoots,
  workspaceTargetRoots,
} from "../src/executors/coverage-paths";
import { filesNamedSince } from "../src/executors/remaining-changes";
import { addCrateRoot, initGitRepository } from "./harness";

// The folder that the paths of a baseline and of a report start from. cargo-affected 0.4.1 uses the
// Cargo workspace and later builds the top of the git repository (ADR-AFFECTED-BASELINE-CONTEXT).

describe("the folder that a baseline's paths start from", () => {
  const targets = ["crates/a/src/lib.rs", "crates/b/src/lib.rs", "../shared/src/lib.rs"];
  let top: string;
  let rust: string;
  let commit: string;

  beforeEach(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-coverage-paths-")));
    rust = join(top, "tools", "rust");
    for (const file of [
      "tools/rust/crates/a/src/lib.rs",
      "tools/rust/crates/b/src/lib.rs",
      "tools/rust/crates/a/tests/gone.rs",
      "tools/shared/src/lib.rs",
      "tools/shared/tests/gone.rs",
      "tools/rust/twice.rs",
      "twice.rs",
      // Another crate of the same path beside the workspace.
      "crates/a/src/lib.rs",
    ]) {
      mkdirSync(dirname(join(top, file)), { recursive: true });
      writeFileSync(join(top, file), "");
    }
    commit = initGitRepository(top);
  });

  afterEach(() => rmSync(top, { recursive: true, force: true }));

  let tests = 0;
  const paths = (roots: string[], sha = commit) => {
    rmSync(join(rust, "target"), { recursive: true, force: true });
    for (const root of roots) {
      addCrateRoot(rust, sha, { binary: "a", name: `t${tests++}` }, root);
    }
    return coveragePaths(rust, targets, process.env);
  };
  const workspace = { gitPrefix: "tools/rust/", stored: "" };
  const repository = { gitPrefix: "tools/rust/", stored: "tools/rust/" };

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("shows in the crate roots of the members, wherever else a file of that path exists", () => {
    expect(paths(["crates/a/src/lib.rs"])).toEqual(workspace);
    expect(paths(["tools/rust/crates/a/src/lib.rs", "tools/shared/src/lib.rs"])).toEqual(
      repository,
    );
    expect(paths(["crates/a/src/lib.rs", "tools/rust/crates/b/src/lib.rs"])).toEqual({
      problem: expect.stringContaining("holds paths relative to the Cargo workspace and paths"),
    });
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("shows for a crate root that is gone in the commit of its collection", () => {
    rmSync(join(rust, "crates/a/tests"), { recursive: true });
    rmSync(join(top, "tools/shared/tests"), { recursive: true });
    expect(paths(["crates/a/tests/gone.rs", "crates/b/src/lib.rs"])).toEqual(workspace);
    expect(paths(["tools/shared/tests/gone.rs", "tools/rust/crates/b/src/lib.rs"])).toEqual(
      repository,
    );
    expect(paths(["crates/a/tests/gone.rs", "tools/rust/crates/b/src/lib.rs"])).toEqual({
      problem: expect.stringContaining("holds paths relative to the Cargo workspace and paths"),
    });
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("is not guessed where the commit holds the file in both folders, or git has no such commit", () => {
    const unclear = {
      problem: expect.stringContaining("does not show whether its paths are relative"),
    };
    expect(paths(["crates/b/src/lib.rs", "twice.rs"])).toEqual(unclear);
    expect(paths(["crates/a/tests/gone.rs"], "a".repeat(40))).toEqual(unclear);
  });

  it("finds cargo's targets in a workspace behind a symbolic link", () => {
    writeFileSync(join(rust, "Cargo.toml"), '[workspace]\nmembers = ["crates/a"]\n');
    writeFileSync(
      join(rust, "crates/a/Cargo.toml"),
      '[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\nautotests = false\n',
    );
    const link = join(top, "link");
    symlinkSync(rust, link);
    const expected = ["crates/a/src/lib.rs"];
    expect(workspaceTargetRoots(link, process.env)).toMatchObject({ targets: expected });
    // The test task has the packages from a cargo that started in the folder.
    const run = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      cwd: link,
      encoding: "utf8",
    });
    expect(targetRoots(JSON.parse(run.stdout).packages, link)).toEqual(expected);
  });

  it("needs no look at the baseline of a workspace at the top of its repository", () => {
    expect(coveragePaths(top, [], process.env)).toEqual({ gitPrefix: "", stored: "" });
  });
});

describe("the report before a --diff collection", () => {
  const old: CoveragePaths = { gitPrefix: "mono/rust/", stored: "" };
  const current: CoveragePaths = { gitPrefix: "mono/rust/", stored: "mono/rust/" };
  const problem = (reported: string[], changed: string[], paths: CoveragePaths, tests = 1) =>
    diffPathsProblem(
      {
        collectShas: [],
        changedFiles: reported.map((path) => ({ path, trackedByCoverage: true })),
        selected: Array.from({ length: tests }, () => ({ binary: "a", name: "t" })),
      },
      changed,
      paths,
    );
  const other = expect.stringContaining("as after a change to another build of cargo-affected");

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("has to name files from the baseline's folder, and may leave some out", () => {
    const changed = ["mono/rust/a.rs", "mono/rust/fixture.bin", "mono/shared/b.rs", "c.rs"];
    expect(problem(["a.rs"], changed, old)).toBeUndefined();
    expect(problem(["a.rs"], changed, current)).toEqual(other);
    const all = ["mono/rust/a.rs", "mono/shared/b.rs", "c.rs"];
    expect(problem(all, changed, current)).toBeUndefined();
    expect(problem(all, changed, old)).toEqual(other);
    // A member beside the workspace folder shows it alone.
    expect(problem(["mono/shared/b.rs"], ["mono/shared/b.rs"], old)).toEqual(other);
    expect(problem(["z.rs"], changed, old)).toContain("names files that git does not list");
  });

  it("is compared with git's own paths where the git repository lies below the Nx root", () => {
    const nxRoot = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-git-below-")));
    try {
      const workspace = join(nxRoot, "rust", "rust");
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "a.rs"), "");
      const commit = initGitRepository(join(nxRoot, "rust"));
      writeFileSync(join(workspace, "a.rs"), "// changed\n");
      const changed = gitChangedFiles(workspace, nxRoot, [commit], process.env);
      if ("problem" in changed) throw new Error(changed.problem);
      expect(changed).toMatchObject({ files: ["rust/rust/a.rs"], fromTop: ["rust/a.rs"] });
      const below = { gitPrefix: "rust/", stored: "" };
      expect(problem(["rust/a.rs"], changed.fromTop, below)).toEqual(other);
      expect(problem(["a.rs"], changed.fromTop, below)).toBeUndefined();
    } finally {
      rmSync(nxRoot, { recursive: true, force: true });
    }
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("has to show the folder where tests are to be collected", () => {
    const unknown = "do not show whether this cargo-affected names files as the baseline does";
    expect(problem([], [], old)).toContain(unknown);
    expect(problem([], ["mono/rust/fixture.bin"], current)).toContain(unknown);
    expect(problem([], [], old, 0)).toBeUndefined();
    expect(problem([], [], { gitPrefix: "", stored: "" })).toBeUndefined();
  });
});

describe("the changed files of a report", () => {
  const old: CoveragePaths = { gitPrefix: "rust/", stored: "" };
  const current: CoveragePaths = { gitPrefix: "rust/", stored: "rust/" };
  const problem = (reported: string[], changed: string[], paths: CoveragePaths, folder = "rust") =>
    reportedPathsProblem(
      {
        collectShas: [],
        changedFiles: reported.map((path) => ({ path, trackedByCoverage: true })),
        selected: [],
      },
      changed,
      folder,
      paths,
    );

  // @mara verifies REQ-SELECTION-SAFETY
  it("have to hold every changed file of the workspace, apart from .profraw files", () => {
    const changed = ["README.md", "rust/a.rs", "rust/data.txt", "rust/default_1.profraw"];
    const missing = "git names the changed file rust/data.txt, which cargo-affected's report";
    expect(problem(["a.rs", "data.txt"], changed, old)).toBeUndefined();
    expect(problem(["a.rs"], changed, old)).toContain(missing);
    expect(problem(["README.md", "rust/a.rs", "rust/data.txt"], changed, current)).toBeUndefined();
    expect(problem(["README.md", "rust/a.rs"], changed, current)).toContain(missing);
    expect(problem(["README.md"], ["README.md"], old)).toBeUndefined();
  });

  // @mara verifies REQ-SELECTION-SAFETY
  it("have to start from the baseline's folder, also where both folders hold a file of one name", () => {
    const changed = ["a.rs", "rust/a.rs"];
    expect(problem(["a.rs", "rust/a.rs"], changed, current)).toBeUndefined();
    expect(problem(["a.rs", "rust/a.rs"], changed, old)).toContain(
      "cargo-affected names files relative to the top of the git repository, and the baseline relative to the Cargo workspace",
    );
    expect(problem(["a.rs"], ["rust/a.rs"], current)).toContain(
      "cargo-affected names files relative to the Cargo workspace, and the baseline relative to the top of the git repository",
    );
  });

  it("start from the git repository where the Nx workspace lies below its top as well", () => {
    const top = { gitPrefix: "", stored: "" };
    expect(problem(["a.rs"], ["a.rs"], top, "")).toBeUndefined();
    const nested = { gitPrefix: "mono/rust/", stored: "mono/rust/" };
    expect(problem(["x.md", "mono/rust/a.rs"], ["../x.md", "rust/a.rs"], nested)).toBeUndefined();
    const root = { gitPrefix: "mono/", stored: "mono/" };
    expect(problem(["x.md", "mono/a.rs"], ["../x.md", "a.rs"], root, "")).toBeUndefined();
  });
});

describe("the files that cargo-affected names after --diff", () => {
  // @mara verifies ADR-FULL-BASELINE-COLLECTION
  it.each([
    { gitPrefix: "", stored: "" },
    { gitPrefix: "rust/", stored: "" },
    { gitPrefix: "rust/", stored: "rust/" },
  ])("have changed lines or are new since a kept collection (%j)", (paths) => {
    const file = (path: string, hunkCommits?: string[]) => ({
      path: paths.stored + path,
      trackedByCoverage: false,
      ...(hunkCommits === undefined ? {} : { hunkCommits }),
    });
    const report = {
      collectShas: [],
      selected: [],
      changedFiles: [
        file("both.rs", ["a", "b"]),
        file("since-a.rs", ["a"]),
        file("new-since-a.rs", ["b"]),
        file("binary-new-since-a"),
      ],
    };
    const named = (commits: string[], added: string[]) =>
      filesNamedSince(
        report,
        commits,
        added.map((path) => paths.gitPrefix + path),
        paths,
      ).map(({ path }) => path.slice(paths.stored.length));
    expect(named(["a"], ["new-since-a.rs", "binary-new-since-a"])).toEqual([
      "both.rs",
      "since-a.rs",
      "new-since-a.rs",
      "binary-new-since-a",
    ]);
    // git still lists the binary file, which has no changed lines, and --diff leaves it unnamed.
    expect(named(["b"], [])).toEqual(["both.rs", "new-since-a.rs"]);
  });
});
