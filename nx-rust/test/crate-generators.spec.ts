import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enclosingWorkspace, excludingEntry } from "../src/generators/crate/enclosing-workspace";
import {
  changedFiles,
  expectStatus,
  FileChanges,
  FixtureName,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  repositoryFiles,
  testEnvironment,
  withoutColours,
} from "./harness";

// Tests for the library and binary generators.

const pluginName = "@convesoft/nx-rust";

interface Run {
  status: number | null;
  output: string;
  /** The files that the run added, removed or changed. */
  changed: string[];
}

/** Runs `nx g` in a copy of `fixture` and hands the result to `test`. */
async function generate(
  fixture: FixtureName,
  files: FileChanges,
  args: string[],
  test: (workspace: FixtureWorkspace, run: Run) => void | Promise<void>,
  cwd = ".",
): Promise<void> {
  const workspace = FixtureWorkspace.create(fixture, files);
  try {
    const before = repositoryFiles(workspace.root);
    const { status, output } = await workspace.nx(["g", ...args], {}, cwd);
    await test(workspace, {
      status,
      output: withoutColours(output),
      changed: changedFiles(before, repositoryFiles(workspace.root)),
    });
  } finally {
    workspace.remove();
  }
}

/** The repository's files after running plain `cargo new` with `args` in the root of a copy of `fixture`. */
function filesAfterCargoNew(
  fixture: FixtureName,
  files: FileChanges,
  args: string[],
): Map<string, string> {
  const workspace = FixtureWorkspace.create(fixture, files);
  try {
    const result = spawnSync("cargo", ["new", ...args], {
      cwd: workspace.root,
      env: testEnvironment(),
      encoding: "utf8",
    });
    expect(result.stderr).toContain("Creating");
    expectStatus(result, 0);
    return repositoryFiles(workspace.root);
  } finally {
    workspace.remove();
  }
}

/** The `cargo new` calls in the log. */
function cargoNewCalls(workspace: FixtureWorkspace) {
  return workspace.cargoCalls().filter((call) => call.args[0] === "new");
}

/**
 * The lines in which Nx lists the changes a generator made to its file tree,
 * as `CREATE <path>`, `UPDATE <path>` or `DELETE <path>`. Nx prints them
 * after the generator returns, with and without `--dry-run`, and init's
 * `--dry-run` test shows such a line.
 */
function treeChanges(output: string): string[] {
  return output.split("\n").filter((line) => /^(CREATE|UPDATE|DELETE) /.test(line));
}

/** The names of the workspace members, as `cargo metadata` reports them, in `folder`. */
function memberNames(workspace: FixtureWorkspace, folder: string): string[] {
  const result = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: join(workspace.root, folder),
    env: testEnvironment(),
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  const report = JSON.parse(result.stdout);
  return report.packages
    .filter((pkg: { id: string }) => report.workspace_members.includes(pkg.id))
    .map((pkg: { name: string }) => pkg.name)
    .sort();
}

function read(workspace: FixtureWorkspace, path: string): string {
  return readFileSync(join(workspace.root, path), "utf8");
}

describe.each([
  ["library", "--lib"],
  ["binary", "--bin"],
])("the %s generator", (generator, flag) => {
  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "creates what cargo new --vcs none creates, also where folders on the way do not exist",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:${generator}`, "rust/libs/parsing/core-kit"],
        (workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(cargoNewCalls(workspace)).toEqual([
            {
              cwd: ".",
              args: ["new", "--vcs", "none", flag, "rust/libs/parsing/core-kit"],
            },
          ]);
          // Cargo added the member; the generator wrote nothing through Nx's tree.
          expect(output).toContain("Adding `core-kit` as member of workspace");
          expect(treeChanges(output)).toEqual([]);
          const expected = filesAfterCargoNew("subfolder-workspace", {}, [
            "--vcs",
            "none",
            flag,
            "rust/libs/parsing/core-kit",
          ]);
          expect(repositoryFiles(workspace.root)).toEqual(expected);
          for (const folder of ["rust/libs", "rust/libs/parsing", "rust/libs/parsing/core-kit"]) {
            expect(existsSync(join(workspace.root, folder, ".git"))).toBe(false);
          }
          // Cargo added the crate to members, once.
          expect(read(workspace, "rust/Cargo.toml")).toContain(
            'members = ["crates/*", "libs/parsing/core-kit"]',
          );
          expect(memberNames(workspace, "rust")).toEqual([
            "api",
            "codegen",
            "core-kit",
            "model",
            "testkit",
          ]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

describe("the crate generators", () => {
  it(
    "leave members as they are where a glob covers the crate",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:library`, "rust/crates/fresh"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual(["rust/crates/fresh/Cargo.toml", "rust/crates/fresh/src/lib.rs"]);
          expect(memberNames(workspace, "rust")).toContain("fresh");
        },
      ),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "give a workspace without members a members list",
    () =>
      generate(
        "subfolder-workspace",
        {
          "host/Cargo.toml":
            '[package]\nname = "host"\nversion = "0.1.0"\nedition = "2024"\n\n[workspace]\n',
          "host/src/lib.rs": "",
        },
        [`${pluginName}:library`, "host/crates/part"],
        (workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(output).toContain("Adding `part` as member of workspace");
          expect(read(workspace, "host/Cargo.toml")).toContain('members = ["crates/part"]');
          expect(memberNames(workspace, "host")).toEqual(["host", "part"]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "pass name and edition to cargo",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:binary`, "rust/tools/tool-dir", "--name", "my-tool", "--edition", "2021"],
        (workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(cargoNewCalls(workspace)[0].args).toEqual([
            "new",
            "--vcs",
            "none",
            "--bin",
            "--name",
            "my-tool",
            "--edition",
            "2021",
            "rust/tools/tool-dir",
          ]);
          const manifest = read(workspace, "rust/tools/tool-dir/Cargo.toml");
          expect(manifest).toContain('name = "my-tool"');
          expect(manifest).toContain('edition = "2021"');
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "leave the edition to the workspace's [workspace.package]",
    () =>
      generate(
        "subfolder-workspace",
        { "rust/Cargo.toml": (manifest) => `${manifest}\n[workspace.package]\nedition = "2021"\n` },
        [`${pluginName}:library`, "rust/crates/inherits"],
        (workspace, { status, output }) => {
          expectStatus({ status, output }, 0);
          expect(read(workspace, "rust/crates/inherits/Cargo.toml")).toContain(
            "edition.workspace = true",
          );
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "resolve a relative directory against the folder nx runs in",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:library`, "crates/from-rust"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(changed).toEqual([
            "rust/crates/from-rust/Cargo.toml",
            "rust/crates/from-rust/src/lib.rs",
          ]);
          expect(cargoNewCalls(workspace)).toEqual([
            { cwd: ".", args: ["new", "--vcs", "none", "--lib", "rust/crates/from-rust"] },
          ]);
        },
        "rust",
      ),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "stop without running cargo where the workspace's exclude covers the folder",
    () =>
      generate(
        "excluded-member",
        {},
        [`${pluginName}:library`, "rust/crates/legacy/part"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 1);
          expect(output).toContain(
            'nx-rust did not create a crate in rust/crates/legacy/part: rust/Cargo.toml lists "crates/legacy" under [workspace] exclude',
          );
          expect(output).toContain('remove "crates/legacy" from exclude in rust/Cargo.toml');
          expect(changed).toEqual([]);
          expect(cargoNewCalls(workspace)).toEqual([]);
          // The positive control: graph creation's cargo calls are logged.
          expect(workspace.cargoCalls()).not.toEqual([]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "say that a crate outside every workspace is standalone",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:binary`, "tools/cli"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(output).toContain(
            "tools/cli lies outside every Cargo workspace, so the crate will be a standalone crate, with its own Cargo.lock and build directory.",
          );
          expect(changed).toEqual(["tools/cli/Cargo.toml", "tools/cli/src/main.rs"]);
          expect(read(workspace, "rust/Cargo.toml")).toBe(
            readFileSync(
              join(__dirname, "fixtures", "subfolder-workspace", "rust", "Cargo.toml"),
              "utf8",
            ),
          );
          expect(memberNames(workspace, "tools/cli")).toEqual(["cli"]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "print the cargo command and change nothing with --dry-run",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:library`, "rust/crates/dry", "--name", "dry-run", "--dry-run"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 0);
          expect(output).toContain(
            "Without --dry-run, nx-rust would run `cargo new --vcs none --lib --name dry-run rust/crates/dry` in the repository root.",
          );
          expect(treeChanges(output)).toEqual([]);
          expect(changed).toEqual([]);
          expect(cargoNewCalls(workspace)).toEqual([]);
        },
      ),
    HARNESS_TIMEOUT,
  );

  it(
    "fail with cargo's message and change nothing where the folder exists",
    () =>
      generate(
        "subfolder-workspace",
        {},
        [`${pluginName}:library`, "rust/crates/model"],
        (workspace, { status, output, changed }) => {
          expectStatus({ status, output }, 1);
          expect(output).toContain(
            "`cargo new --vcs none --lib rust/crates/model` failed with status 101:",
          );
          expect(output).toMatch(/destination `.*rust\/crates\/model` already exists/);
          expect(changed).toEqual([]);
        },
      ),
    HARNESS_TIMEOUT,
  );
});

describe("the workspace that encloses a new crate", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-enclosing-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function write(path: string, content: string): void {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  it("is the nearest manifest above the folder with a [workspace] table", () => {
    write("Cargo.toml", '[workspace]\nexclude = ["inner/vendor"]\n');
    write("inner/Cargo.toml", '[package]\nname = "inner"\n');
    write("inner/nested/Cargo.toml", '[workspace]\nexclude = ["vendor"]\n');

    expect(enclosingWorkspace(join(root, "inner", "nested", "crates", "a"))).toEqual({
      manifest: join(root, "inner", "nested", "Cargo.toml"),
      exclude: ["vendor"],
    });
    // A package without [workspace] does not enclose.
    expect(enclosingWorkspace(join(root, "inner", "a"))?.manifest).toBe(join(root, "Cargo.toml"));
  });

  it("is none outside every workspace", () => {
    write("Cargo.toml", '[package]\nname = "host"\n');

    // The temporary folder lies in no workspace either.
    expect(enclosingWorkspace(join(root, "a"))).toBeUndefined();
  });

  it("leaves a folder out when an exclude entry is the folder or a folder above it", () => {
    const workspace = {
      manifest: join(root, "Cargo.toml"),
      exclude: ["vendor/*", "legacy", "crates/old"],
    };

    expect(excludingEntry(workspace, join(root, "legacy"))).toBe("legacy");
    expect(excludingEntry(workspace, join(root, "legacy", "a", "b"))).toBe("legacy");
    expect(excludingEntry(workspace, join(root, "crates", "old", "a"))).toBe("crates/old");
    // Cargo reads entries as paths, not as globs, and compares whole folder names.
    expect(excludingEntry(workspace, join(root, "vendor", "a"))).toBeUndefined();
    expect(excludingEntry(workspace, join(root, "crates", "older"))).toBeUndefined();
    expect(excludingEntry(workspace, join(root, "crates"))).toBeUndefined();
  });
});
