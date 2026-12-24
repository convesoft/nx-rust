import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CoveragePaths,
  coveragePaths,
  reportedPathsProblem,
} from "../src/executors/coverage-paths";
import { addCrateRoot, initGitRepository } from "./harness";

// The folder that the paths of a baseline and of a report start from. cargo-affected 0.4.1 uses the
// Cargo workspace and later builds the top of the git repository (ADR-AFFECTED-BASELINE-CONTEXT).

// @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
describe("the folder that a baseline's paths start from", () => {
  let top: string;
  let rust: string;

  beforeEach(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-coverage-paths-")));
    rust = join(top, "tools", "rust");
    for (const file of ["tools/rust/crates/a/src/lib.rs", "tools/rust/crates/b/src/lib.rs"]) {
      write(file);
    }
    initGitRepository(top);
  });

  afterEach(() => rmSync(top, { recursive: true, force: true }));

  const write = (path: string) => {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    writeFileSync(join(top, path), "");
  };
  let tests = 0;
  const add = (root: string, workspace = rust) =>
    addCrateRoot(workspace, "abc", { binary: "a", name: `t${tests++}` }, root);

  it("shows in the crate roots of the tests, also after a crate is gone", () => {
    add("crates/a/src/lib.rs");
    add("crates/gone/src/lib.rs");
    expect(coveragePaths(rust, process.env)).toEqual({ gitPrefix: "tools/rust/", stored: "" });

    rmSync(join(rust, "target"), { recursive: true });
    add("tools/rust/crates/a/src/lib.rs");
    add("tools/rust/crates/gone/src/lib.rs");
    // A member beside the workspace folder.
    write("tools/shared/src/lib.rs");
    add("tools/shared/src/lib.rs");
    expect(coveragePaths(rust, process.env)).toEqual({
      gitPrefix: "tools/rust/",
      stored: "tools/rust/",
    });
  });

  it("is not guessed where the baseline holds both or shows neither", () => {
    write("crates/a/src/lib.rs");
    add("crates/a/src/lib.rs");
    expect(coveragePaths(rust, process.env)).toEqual({
      problem: expect.stringContaining("does not show whether its paths are relative"),
    });
    // The other crate root settles it.
    add("crates/b/src/lib.rs");
    expect(coveragePaths(rust, process.env)).toMatchObject({ stored: "" });
    add("tools/rust/crates/b/src/lib.rs");
    expect(coveragePaths(rust, process.env)).toEqual({
      problem: expect.stringContaining("holds paths relative to the Cargo workspace and paths"),
    });
  });

  it("needs no look at the baseline of a workspace at the top of its repository", () => {
    expect(coveragePaths(top, process.env)).toEqual({ gitPrefix: "", stored: "" });
  });
});

// @mara verifies REQ-SELECTION-SAFETY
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

  it("have to hold every changed file of the workspace, apart from .profraw files", () => {
    const changed = ["README.md", "rust/a.rs", "rust/data.txt", "rust/default_1.profraw"];
    const missing = "git names the changed file rust/data.txt, which cargo-affected's report";
    expect(problem(["a.rs", "data.txt"], changed, old)).toBeUndefined();
    expect(problem(["a.rs"], changed, old)).toContain(missing);
    expect(problem(["README.md", "rust/a.rs", "rust/data.txt"], changed, current)).toBeUndefined();
    expect(problem(["README.md", "rust/a.rs"], changed, current)).toContain(missing);
    expect(problem(["README.md"], ["README.md"], old)).toBeUndefined();
  });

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
