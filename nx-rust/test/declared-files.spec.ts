import { execFileSync } from "node:child_process";
import {
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { patternsBelow } from "../src/graph/declared-files";
import { nxSegmentMatcher } from "../src/graph/nx-glob";
import { escapeGlob } from "../src/graph/visibility";
import {
  applyFileChanges,
  expectStatus,
  FileChanges,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  inFixture,
  testEnvironment,
} from "./harness";

// Tests for declared files that the matrix in
// cache-keys.spec.ts does not: what `nx affected` selects after a commit or
// with --files, declared files that Git or Nx ignores and declared links,
// each hashed twice in one workspace as consecutive runs hash them, patterns
// that name files of other projects, and the graph-creation errors of
// REQ-FILE-INPUTS-HASHABLE.
//
// In declared-files, the workspace table declares proto/**/*.proto for every
// member, and api's own table declares docs/banner.txt. app depends on api;
// other depends on neither. rust is the folder of the workspace project rust.

/** The cached targets of a crate and the workspace project's `doc`. */
const cachedTargets = ["build", "check", "lint", "test", "fmt-check", "doc"];

/** The cached tasks of the crates that declare or depend on a file of api's, and their workspace's `doc`. */
const apiAndDependents = [
  ...["api", "app"].flatMap((crate) =>
    ["build", "check", "fmt-check", "lint", "test"].map((target) => `${crate}:${target}`),
  ),
  "rust:doc",
].sort();

/** A change to api's own table that declares `patterns` in place of docs/banner.txt. */
function apiDeclares(...patterns: string[]): FileChanges {
  return {
    "rust/crates/api/Cargo.toml": (manifest) =>
      manifest.replace(
        'fileInputs = ["../../../docs/banner.txt"]',
        `fileInputs = ${JSON.stringify(patterns)}`,
      ),
  };
}

/** Runs git in the workspace, as a user without a configuration of their own would. */
function git(workspace: FixtureWorkspace, ...args: string[]): string {
  const env = testEnvironment();
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete env[name];
  }
  return execFileSync(
    "git",
    // What the user's own configuration ignores must not decide what is committed.
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.excludesFile=/dev/null",
      ...args,
    ],
    { cwd: workspace.root, env, encoding: "utf8" },
  );
}

/**
 * Makes the workspace a git repository with one commit of every file, and
 * of `forced`, which Git ignores. The links that the harness puts into the
 * root `node_modules` and Nx's own data stay out of it.
 */
function commitWorkspace(workspace: FixtureWorkspace, forced: string[] = []): void {
  git(workspace, "init", "-q");
  writeFileSync(join(workspace.root, ".git", "info", "exclude"), "/node_modules/\n/.nx/\n");
  git(workspace, "add", "-A");
  if (forced.length > 0) {
    git(workspace, "add", "-f", ...forced);
  }
  git(workspace, "commit", "-q", "-m", "base");
}

/** Applies `changes` and commits every change to a tracked file. */
function commitChanges(workspace: FixtureWorkspace, changes: FileChanges): void {
  applyFileChanges(workspace.root, changes);
  git(workspace, "add", "-A");
  git(workspace, "commit", "-q", "-a", "-m", "change");
}

let graphs = 0;

/**
 * The cached tasks that `nx affected` selects with `args`, without the
 * tasks that those depend on.
 */
async function affectedTasks(workspace: FixtureWorkspace, args: string[]): Promise<string[]> {
  // Outside the repository, so that Nx does not see it.
  const file = join(workspace.root, "..", `affected-${++graphs}.json`);
  const { status, output } = await workspace.nx([
    "affected",
    "-t",
    ...cachedTargets,
    ...args,
    `--graph=${file}`,
  ]);
  expectStatus({ status, output }, 0);
  const { tasks } = JSON.parse(readFileSync(file, "utf8"));
  return Object.keys(tasks.tasks)
    .filter((id) => cachedTargets.includes(id.split(":")[1]))
    .sort();
}

/** What a change to one declared file does to the keys of some tasks and to `nx affected`. */
interface DeclaredFileOutcome {
  /** Whether the key of each task changed. */
  keysDiffer: Record<string, boolean>;
  /** What `nx affected` selects for the commit that changed the file. */
  afterCommit: string[];
  /** What `nx affected --files=<file>` selects. */
  withFiles: string[];
}

/**
 * Commits the fixture with `files` and `links`, `changed` also where Git
 * ignores it, hashes `tasks`, by default `api:test` and `app:test`, commits
 * a change to `changed`, hashes them again in the same workspace and asks
 * `nx affected` what the commit and `--files` select.
 */
async function changeDeclaredFile(options: {
  files: FileChanges;
  changed: string;
  links?: Record<string, string>;
  tasks?: string[];
}): Promise<DeclaredFileOutcome> {
  const { tasks = ["api:test", "app:test"] } = options;
  const workspace = FixtureWorkspace.create("declared-files", options.files);
  try {
    for (const [link, target] of Object.entries(options.links ?? {})) {
      symlinkSync(target, join(workspace.root, link));
      // Nx reads a link that changed within the last moment again at the
      // next hash, as it would any such file; a link of a checkout is older.
      const minuteAgo = Date.now() / 1000 - 60;
      lutimesSync(join(workspace.root, link), minuteAgo, minuteAgo);
    }
    commitWorkspace(workspace, [options.changed]);
    const before = await workspace.hashTasks(tasks);
    commitChanges(workspace, { [options.changed]: (current) => `${current ?? ""}changed\n` });
    const after = await workspace.hashTasks(tasks);
    return {
      keysDiffer: Object.fromEntries(
        tasks.map((task) => [task, before[task].value !== after[task].value]),
      ),
      afterCommit: await affectedTasks(workspace, ["--base=HEAD~1", "--head=HEAD"]),
      withFiles: await affectedTasks(workspace, [`--files=${options.changed}`]),
    };
  } finally {
    workspace.remove();
  }
}

const bothDiffer = { "api:test": true, "app:test": true };

/** What a commit that changes one file does to the keys of some tasks and to `nx affected`. */
interface FileChangeOutcome extends DeclaredFileOutcome {
  /** The file that the commit changed. */
  changed: string;
}

/**
 * Commits the fixture with `files`, then for each file of `changed` in turn
 * hashes `tasks`, commits a change to the file, hashes them again in the
 * same workspace and asks `nx affected` what the commit and `--files` select.
 */
async function changeFilesInTurn(options: {
  fixture?: "declared-files" | "undeclared-files";
  files: FileChanges;
  changed: string[];
  tasks: string[];
}): Promise<FileChangeOutcome[]> {
  const workspace = FixtureWorkspace.create(options.fixture ?? "declared-files", options.files);
  try {
    commitWorkspace(workspace);
    const outcomes: FileChangeOutcome[] = [];
    for (const changed of options.changed) {
      const before = await workspace.hashTasks(options.tasks);
      commitChanges(workspace, { [changed]: (current) => `${current ?? ""}// changed\n` });
      const after = await workspace.hashTasks(options.tasks);
      outcomes.push({
        changed,
        keysDiffer: Object.fromEntries(
          options.tasks.map((task) => [task, before[task].value !== after[task].value]),
        ),
        afterCommit: await affectedTasks(workspace, ["--base=HEAD~1", "--head=HEAD"]),
        withFiles: await affectedTasks(workspace, [`--files=${changed}`]),
      });
    }
    return outcomes;
  } finally {
    workspace.remove();
  }
}

describe("declared files", () => {
  describe("in nx affected", () => {
    it(
      "select the cached tasks of the crate that declares the file, of its dependents and their workspace's doc",
      async () => {
        const outcome = await changeDeclaredFile({ files: {}, changed: "docs/banner.txt" });

        expect(outcome).toEqual({
          keysDiffer: bothDiffer,
          afterCommit: apiAndDependents,
          withFiles: apiAndDependents,
        });
      },
      HARNESS_TIMEOUT,
    );

    it(
      "select the tasks of every member for a file that the workspace table declares",
      async () => {
        const outcome = await changeDeclaredFile({ files: {}, changed: "proto/greeting.proto" });
        const everyMember = [
          ...["api", "app", "other"].flatMap((crate) =>
            ["build", "check", "fmt-check", "lint", "test"].map((target) => `${crate}:${target}`),
          ),
          "rust:doc",
        ].sort();

        expect(outcome.afterCommit).toEqual(everyMember);
        expect(outcome.withFiles).toEqual(everyMember);
      },
      HARNESS_TIMEOUT,
    );
  });

  describe("that Git or Nx ignores", () => {
    it(
      "change the keys but select no task when the root .gitignore ignores the file",
      async () => {
        const outcome = await changeDeclaredFile({
          files: {
            ".gitignore": (current) => `${current}generated/\n`,
            "generated/schema.json": "{}\n",
            ...apiDeclares("../../../generated/schema.json"),
          },
          changed: "generated/schema.json",
        });

        expect(outcome).toEqual({ keysDiffer: bothDiffer, afterCommit: [], withFiles: [] });
      },
      HARNESS_TIMEOUT,
    );
  });

  describe("through a symbolic link to a folder whose name holds glob characters", () => {
    // The fixed part of the pattern resolves to that folder, whose name Nx
    // would read as a glob unless it is escaped.
    it("escapes brackets, braces, and parentheses in resolved link targets", () => {
      expect(escapeGlob("shared/real[1]")).toBe("shared/real\\[1\\]");
      expect(escapeGlob("shared/gen{x}")).toBe("shared/gen\\{x\\}");
      expect(escapeGlob("shared/old(1)")).toBe("shared/old\\(1\\)");
    });
  });

  describe("whose folder holds Cargo's build directory", () => {
    // rust/target is the build and artifact directory of the workspace in
    // rust; .gitignore ignores it, but Nx reads filesets with includeIgnored
    // from the disk.
    const tasks = ["api:build", "api:check", "api:lint", "api:test", "app:test", "rust:doc"];

    it.each([["../../**"]])(
      "leave it out of the key, so that a build changes no key, for %s",
      (pattern) =>
        inFixture("declared-files", apiDeclares(pattern), async (workspace) => {
          const graph = await workspace.graph();
          expect(graph.projects.api.namedInputs.default).toContainEqual({
            fileset: "!{workspaceRoot}/rust/target",
            includeIgnored: true,
          });
          const before = await workspace.hashTasks(tasks);
          execFileSync("cargo", ["build", "-p", "other", "--offline"], {
            cwd: join(workspace.root, "rust"),
            env: testEnvironment({ RUSTUP_AUTO_INSTALL: "0" }),
            stdio: "pipe",
          });
          // Positive control: the build wrote its outputs there.
          expect(readdirSync(join(workspace.root, "rust", "target", "debug"))).toContain(
            "libother.rlib",
          );
          const after = await workspace.hashTasks(tasks);

          expect(
            Object.fromEntries(
              tasks.map((task) => [task, before[task].value !== after[task].value]),
            ),
          ).toEqual(Object.fromEntries(tasks.map((task) => [task, false])));
        }),
      HARNESS_TIMEOUT,
    );
  });

  describe("that Nx cannot hash", () => {
    /** The message of the graph-creation error for each manifest and pattern, in order. */
    async function graphErrors(workspace: FixtureWorkspace): Promise<string[]> {
      const error = await workspace.graph().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(GraphCreationError);
      // Nx lists each plugin error, and then repeats it, so each message is taken once.
      const lines = (error as Error).message
        .split("\n")
        .filter((line) => line.includes("the fileInputs pattern"))
        .map((line) => line.replace(/^\s*(- )?/, ""));
      return [...new Set(lines)];
    }

    const runtimeAdvice =
      "To key the crate's tasks on such files, add a command to runtimeInputs that prints them or a hash of them; nx affected does not see a change to its output.";

    // @mara verifies REQ-FILE-INPUTS-HASHABLE
    it(
      "fail graph creation for patterns that resolve outside the repository, naming each manifest and pattern once",
      () =>
        inFixture(
          "declared-files",
          {
            "rust/Cargo.toml": (manifest) =>
              manifest.replace(
                'fileInputs = ["../proto/**/*.proto"]',
                'fileInputs = ["../proto/**/*.proto", "../../shared/**/*.proto"]',
              ),
          },
          async (workspace) => {
            const outside = dirname(workspace.root);
            mkdirSync(join(outside, "elsewhere"));
            writeFileSync(join(outside, "elsewhere", "file.txt"), "");
            symlinkSync(join(outside, "elsewhere"), join(workspace.root, "docs", "linked"));
            symlinkSync(
              join(outside, "elsewhere", "file.txt"),
              join(workspace.root, "docs", "file-link.txt"),
            );
            // A link to a folder that does not exist yet.
            symlinkSync(join(outside, "later"), join(workspace.root, "docs", "later"));
            applyFileChanges(
              workspace.root,
              apiDeclares(
                "../../../docs/banner.txt",
                "../../../../outside.txt",
                join(outside, "elsewhere", "*.txt"),
                "../../../docs/linked/file.txt",
                "../../../docs/file-link.txt",
                "../../../docs/later/*.txt",
              ),
            );

            expect(await graphErrors(workspace)).toEqual([
              `rust/Cargo.toml: the fileInputs pattern "../../shared/**/*.proto" resolves to ${outside}/shared/**/*.proto, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../../outside.txt" resolves to ${outside}/outside.txt, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "${outside}/elsewhere/*.txt" resolves to ${outside}/elsewhere/*.txt, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../docs/linked/file.txt" resolves to ${outside}/elsewhere/file.txt, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../docs/file-link.txt" resolves to ${outside}/elsewhere/file.txt, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../docs/later/*.txt" resolves to ${outside}/later/*.txt, outside the repository, whose files Nx does not track. ${runtimeAdvice}`,
            ]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-FILE-INPUTS-HASHABLE
    it(
      "fail graph creation for patterns with a .. segment after a glob character",
      () =>
        inFixture(
          "declared-files",
          apiDeclares("../../../proto/*/../greeting.proto", "../../../{docs,..}/banner.txt"),
          async (workspace) => {
            const advice =
              'has a ".." segment after a glob character, so that nx-rust cannot tell which folder it reaches, and Nx cannot hash it. Put every ".." before the first glob character, such as "*", "?" or "{".';

            expect(await graphErrors(workspace)).toEqual([
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../proto/*/../greeting.proto" ${advice}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../../../{docs,..}/banner.txt" ${advice}`,
            ]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-FILE-INPUTS-HASHABLE
    it(
      "fail graph creation for patterns that resolve into the workspace's build or artifact directory",
      () =>
        inFixture(
          "declared-files",
          {
            "rust/.cargo/config.toml": '[build]\nbuild-dir = "build-cache"\n',
            ...apiDeclares(
              "../../target/debug/api",
              "../../build-cache/**/output",
              "../../../docs/output-link.txt",
            ),
            "rust/crates/other/Cargo.toml": (manifest) =>
              `${manifest}\n[package.metadata.nx]\nfileInputs = ["../../target"]\n`,
          },
          async (workspace) => {
            // A link inside the repository to a file that a build writes.
            symlinkSync(
              "../rust/target/debug/output.txt",
              join(workspace.root, "docs", "output-link.txt"),
            );

            expect(await graphErrors(workspace)).toEqual([
              'rust/crates/api/Cargo.toml: the fileInputs pattern "../../target/debug/api" resolves into rust/target, Cargo\'s artifact directory of the Cargo workspace in rust. Cargo writes the files there; declare the files that they are made from instead.',
              'rust/crates/api/Cargo.toml: the fileInputs pattern "../../build-cache/**/output" resolves into rust/build-cache, Cargo\'s build directory of the Cargo workspace in rust. Cargo writes the files there; declare the files that they are made from instead.',
              'rust/crates/api/Cargo.toml: the fileInputs pattern "../../../docs/output-link.txt" resolves into rust/target, Cargo\'s artifact directory of the Cargo workspace in rust. Cargo writes the files there; declare the files that they are made from instead.',
              'rust/crates/other/Cargo.toml: the fileInputs pattern "../../target" resolves into rust/target, Cargo\'s artifact directory of the Cargo workspace in rust. Cargo writes the files there; declare the files that they are made from instead.',
            ]);
          },
        ),
      HARNESS_TIMEOUT,
    );
  });

  describe("that name files of other projects", () => {
    // A pattern of api that starts in rust/crates starts inside the folder of
    // the workspace project rust, so that Nx matches it against rust's own
    // files only. The filesets for the folders of
    // the crates below are what reach their files.

    /** The tasks of api that compile, and its workspace's doc. */
    const apiCompiling = ["api:build", "api:check", "api:lint", "api:test", "rust:doc"];
    const everyKeyDiffers = Object.fromEntries(apiCompiling.map((task) => [task, true]));
    const declared = (path: string) => ({
      fileset: `{workspaceRoot}/${path}`,
      includeIgnored: true,
    });
    /** A change to the workspace table that declares `pattern` beside proto/**\/*.proto. */
    const workspaceDeclares = (pattern: string): FileChanges => ({
      "rust/Cargo.toml": (manifest) =>
        manifest.replace(
          'fileInputs = ["../proto/**/*.proto"]',
          `fileInputs = ["../proto/**/*.proto", ${JSON.stringify(pattern)}]`,
        ),
    });

    it(
      "give a fileset for each folder of the plugin's projects below where a pattern starts, unless it starts at the repository root",
      () =>
        inFixture(
          "declared-files",
          {
            ...workspaceDeclares("crates/*/templates/**"),
            ...apiDeclares(
              "../*/src/**",
              "../a*/src/main.rs",
              "../app/**",
              "../../../*/banner.txt",
            ),
          },
          async (workspace) => {
            const graph = await workspace.graph();
            const templates = [
              declared("rust/crates/*/templates/**"),
              ...["api", "app", "other"].map((crate) =>
                declared(`rust/crates/${crate}/templates/**`),
              ),
            ];

            expect(graph.projects.api.namedInputs.default).toEqual([
              "{projectRoot}/**/*",
              "{workspaceRoot}/rust/Cargo.toml",
              declared("proto/**/*.proto"),
              ...templates,
              declared("rust/crates/*/src/**"),
              declared("rust/crates/api/src/**"),
              declared("rust/crates/app/src/**"),
              declared("rust/crates/other/src/**"),
              // Its last segment is a name, which may be a folder's.
              declared("rust/crates/a*/src/main.rs"),
              declared("rust/crates/a*/src/main.rs/**"),
              declared("rust/crates/api/src/main.rs"),
              declared("rust/crates/app/src/main.rs"),
              declared("rust/crates/app/**"),
              declared("*/banner.txt"),
              declared("*/banner.txt/**"),
              // A pattern that starts at the repository root holds rust/target.
              { fileset: "!{workspaceRoot}/rust/target", includeIgnored: true },
            ]);
            expect(graph.projects.other.namedInputs.default).toEqual([
              "{projectRoot}/**/*",
              "{workspaceRoot}/rust/Cargo.toml",
              declared("proto/**/*.proto"),
              ...templates,
            ]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    // rust/crates/assets is no crate: the workspace excludes it, and its
    // files belong to the workspace project rust.
    const sibling = "rust/crates/app/src/main.rs";
    const noCrate = "rust/crates/assets/src/main.rs";
    const withFilesOfNoCrate: FileChanges = {
      "rust/Cargo.toml": (manifest) =>
        manifest.replace(
          'members = ["crates/*"]',
          'members = ["crates/*"]\nexclude = ["crates/assets"]',
        ),
      [noCrate]: "fn main() {}\n",
      "rust/banner.txt": "Built in rust\n",
    };

    it.each([["../app/**", [sibling]]])(
      "change the keys of check, lint, test, build and doc and select the tasks for each file of another project and of no crate that %s names",
      async (pattern, changed) => {
        const outcomes = await changeFilesInTurn({
          files: { ...withFilesOfNoCrate, ...apiDeclares(pattern) },
          changed,
          tasks: apiCompiling,
        });

        expect(outcomes).toEqual(
          changed.map((file) => ({
            changed: file,
            keysDiffer: everyKeyDiffers,
            afterCommit: apiAndDependents,
            withFiles: apiAndDependents,
          })),
        );
      },
      HARNESS_TIMEOUT,
    );

    /** The lines of the graph-creation error about a project folder that a pattern names. */
    async function uncoveredFolderErrors(workspace: FixtureWorkspace): Promise<string[]> {
      const error = await workspace.graph().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(GraphCreationError);
      const lines = (error as Error).message
        .split("\n")
        .filter((line) => line.includes("which Nx would leave out of the cache keys"))
        .map((line) => line.replace(/^.*?(?=rust\/)/, ""));
      return [...new Set(lines)];
    }

    // web is a project of its own, from a project.json, inside app's folder.
    const withWeb: FileChanges = {
      "rust/crates/app/web/project.json": JSON.stringify({ name: "web" }),
      "rust/crates/app/web/index.js": "export {};\n",
    };
    const remedyOf = (manifest: string, root: string, owner: string, ...lines: string[]) =>
      [
        `The pattern starts in ${root}, inside the folder of the project "${owner}", and Nx matches such a pattern only against that project's own files, not against those of a project in a folder below it.`,
        `nx-rust adds a pattern for the folder of each project that it creates, but "web" comes from another plugin or entry.`,
        `Add ${lines.join(" and ")} beside it in the fileInputs of ${manifest}, or narrow the pattern so that it does not reach rust/crates/app/web.`,
      ].join(" ");

    it(
      "fail graph creation for a pattern that names files of another plugin's project in a folder below where it starts, naming the crates and the pattern to add",
      () =>
        inFixture(
          "declared-files",
          {
            ...withWeb,
            ...workspaceDeclares("crates/*/w*/**"),
            ...apiDeclares("../app/**", "../*/src/**"),
          },
          async (workspace) => {
            expect(await uncoveredFolderErrors(workspace)).toEqual([
              `rust/Cargo.toml: the fileInputs pattern "crates/*/w*/**" of the crates api, app and other names files in rust/crates/app/web, the folder of the project "web", which Nx would leave out of the cache keys. ${remedyOf("rust/Cargo.toml", "rust/crates", "rust", '"crates/app/web/**"')}`,
              `rust/crates/api/Cargo.toml: the fileInputs pattern "../app/**" of the crate api names files in rust/crates/app/web, the folder of the project "web", which Nx would leave out of the cache keys. ${remedyOf("rust/crates/api/Cargo.toml", "rust/crates/app", "app", '"../app/web/**"')}`,
            ]);
          },
        ),
      HARNESS_TIMEOUT,
    );

    it(
      "change the keys and select the tasks for a file of another plugin's project once the manifest adds the pattern that the error shows",
      async () => {
        const outcomes = await changeFilesInTurn({
          files: { ...withWeb, ...apiDeclares("../app/**", "../app/web/**") },
          changed: ["rust/crates/app/web/index.js"],
          tasks: apiCompiling,
        });

        expect(outcomes).toEqual([
          {
            changed: "rust/crates/app/web/index.js",
            keysDiffer: everyKeyDiffers,
            afterCommit: apiAndDependents,
            withFiles: apiAndDependents,
          },
        ]);
      },
      HARNESS_TIMEOUT,
    );

    // Two members in folders below other's: other/nest and other/nest/deep.
    const withNested: FileChanges = {
      "rust/Cargo.toml": (manifest) =>
        manifest.replace(
          'members = ["crates/*"]',
          'members = ["crates/*", "crates/other/nest", "crates/other/nest/deep"]',
        ),
      "rust/crates/other/nest/Cargo.toml":
        '[package]\nname = "nest"\nversion = "0.1.0"\nedition = "2024"\n',
      "rust/crates/other/nest/src/lib.rs": "",
      "rust/crates/other/nest/deep/Cargo.toml":
        '[package]\nname = "deep"\nversion = "0.1.0"\nedition = "2024"\n',
      "rust/crates/other/nest/deep/src/lib.rs": "",
    };

    // web is a project of its own, from a project.json, beside the crates;
    // the workspace excludes its folder.
    const withWebBeside: FileChanges = {
      "rust/Cargo.toml": (manifest) =>
        manifest.replace(
          'members = ["crates/*"]',
          'members = ["crates/*"]\nexclude = ["crates/web"]',
        ),
      "rust/crates/web/project.json": JSON.stringify({ name: "web" }),
      "rust/crates/web/src/index.js": "export {};\n",
      "rust/crates/web/src/lib.rs": "",
    };
    const withNestedAndWebBeside: FileChanges = {
      "rust/Cargo.toml": (manifest) =>
        manifest.replace(
          'members = ["crates/*"]',
          'members = ["crates/*", "crates/other/nest", "crates/other/nest/deep"]\nexclude = ["crates/web"]',
        ),
    };

    /** The patterns that an error about project folders gives to add. */
    function remedies(message: string): string[] {
      const lines = message
        .split("\n")
        .filter((line) => line.includes("which Nx would leave out of the cache keys"));
      return [
        ...new Set(
          lines.flatMap((line) =>
            [
              ...(/ Add (.*) beside it in the fileInputs of /.exec(line)?.[1] ?? "").matchAll(
                /"(?:[^"\\]|\\.)*"/g,
              ),
            ].map(([quoted]) => JSON.parse(quoted) as string),
          ),
        ),
      ];
    }

    it.each(["../*/src/**", "../{app,web}/src/**", "../**/src/**"])(
      "hash every file that Nx's own glob finds for %s, and fail graph creation only where it reaches a project folder that the crate's filesets leave out",
      (pattern) =>
        inFixture(
          "declared-files",
          { ...withNested, ...withWebBeside, ...withNestedAndWebBeside, ...apiDeclares(pattern) },
          async (workspace) => {
            // What the pattern names in the repository, as Nx's glob reads it
            // without projects, with everything below what it names where it
            // names folders: a trailing "/" or a last segment that is a name.
            const glob = posix.normalize(`rust/crates/api/${pattern}`);
            const folders =
              glob.endsWith("/") || !/[*?[\]{}()\\]/.test(glob.split("/").pop() ?? "");
            const named = await workspace.glob(
              folders ? [glob, `${glob.replace(/\/$/, "")}/**`] : [glob],
            );
            const error = await workspace.graph().then(
              () => undefined,
              (error: unknown) => error as Error,
            );
            // An error must be about a folder that the pattern reaches, and give
            // the patterns that cover it.
            const added = error === undefined ? [] : remedies(error.message);
            const reachesWeb = named.some((file) => file.startsWith("rust/crates/web/"));
            expect({
              pattern,
              failure: error && {
                reachesWeb,
                addsWeb: added.some((line) => line.startsWith("../web/")),
              },
            }).toEqual({ pattern, failure: error && { reachesWeb: true, addsWeb: true } });
            applyFileChanges(workspace.root, {
              "rust/crates/api/Cargo.toml": (manifest) =>
                manifest.replace(
                  `fileInputs = ${JSON.stringify([pattern])}`,
                  `fileInputs = ${JSON.stringify([pattern, ...added])}`,
                ),
            });
            const files = await workspace.taskFiles(["api:check"]);

            expect({
              pattern,
              missing: named.filter((file) => !files["api:check"].includes(file)),
            }).toEqual({
              pattern,
              missing: [],
            });
          },
        ),
      HARNESS_TIMEOUT,
    );
  });

  describe("patternsBelow", () => {
    // Matched as Nx matches a segment of a fileset, with its conversion of groups.
    const matches = nxSegmentMatcher(join(__dirname, "..", ".."));

    it.each([
      ["*/**", ["app"], false, ["**"]],
      ["*/src/main.rs", ["app"], true, ["src/main.rs"]],
      ["**/*.proto", ["a", "b"], false, ["**/*.proto"]],
      // ...while one that names folders names everything below them.
      ["*", ["app", "web"], true, ["**"]],
      // Without a glob, the pattern names a folder and everything below it.
      ["", ["app", "web"], true, ["**"]],
      ["\\*/src/**", ["*"], false, ["src/**"]],
      ["@(app|lib)/src/**", ["lib"], false, ["src/**"]],
      ["!(app)/src/**", ["app"], false, []],
      // Nx reads `+(…)` as one of its alternatives, and `*(…)` before
      // another segment as any name.
      ["+(app|web)/src/**", ["web"], false, ["src/**"]],
      ["*/w*/**", ["app"], false, ["w*/**"]],
    ])(
      "gives for %j below %j, naming folders: %j, the patterns %j",
      (glob, names, folders, expected) => {
        expect(patternsBelow(glob, names, { folders, matches })).toEqual(expected);
      },
    );
  });
});
