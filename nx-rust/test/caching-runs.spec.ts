import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import {
  CompilerLinks,
  expectStatus,
  FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  packageSpec,
  pinnedToolchain,
  pinnedToolchainBesideDefault,
  programVersion,
  taskCalls as harnessTaskCalls,
  testEnvironment,
  withoutColours,
  taskOutput,
  workspaceArgs,
} from "./harness";

// Nx runs check cache restores with a missing toolchain, a configured
// compiler, and target defaults where the artifact directory
// lies outside the repository. caching.spec.ts checks the declared inputs
// and outputs, cache-keys.spec.ts the keys, target-defaults.spec.ts the
// other cases of the report.

/** Runs Nx in the workspace with static output, its colours removed. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ status: number | null; output: string }> {
  const { status, output } = await workspace.nx([...args, "--output-style=static"], env);
  return { status, output: withoutColours(output) };
}

/** The cargo calls of tasks other than the lockfile task, as `<args>`, sorted. */
function taskCalls(workspace: FixtureWorkspace): string[] {
  return harnessTaskCalls(workspace)
    .map((call) => call.args.join(" "))
    .sort();
}

/** How Nx marks a task that it restored from the cache, with or without copying outputs. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

/** Every file below `folder` with its modification time, by path relative to it. */
function modificationTimes(folder: string): Record<string, number> {
  const times: Record<string, number> = {};
  if (!existsSync(folder)) {
    return times;
  }
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      times[relative(folder, path)] = statSync(path).mtimeMs;
    }
  }
  return times;
}

describe("a run with the plugin's executor", () => {
  it(
    "stores the cached targets, restores their final artifacts and nothing of the build directory, and runs the uncached ones every time",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        "rust/crates/core/Cargo.toml": (manifest) =>
          `${manifest}\n[lib]\ncrate-type = ["cdylib", "staticlib", "rlib"]\n`,
      });
      try {
        // A build directory outside the repository, as the guide recommends,
        // beside the copy, so that removing the workspace removes it too.
        const buildDirectory = join(workspace.root, "..", "build-dir");
        mkdirSync(join(workspace.root, "rust", ".cargo"));
        writeFileSync(
          join(workspace.root, "rust", ".cargo", "config.toml"),
          `[build]\nbuild-dir = "${buildDirectory}"\n`,
        );
        const crateTasks = ["build", "check", "lint", "test", "fmt-check", "fmt"];
        const run = async () => {
          workspace.cargo.clear();
          const crates = await nx(workspace, [
            "run-many",
            "-t",
            ...crateTasks,
            "-p",
            "cli",
            "core-lib",
          ]);
          const doc = await nx(workspace, ["run", "rust:doc"]);
          expectStatus(crates, 0);
          expectStatus(doc, 0);
          return `${crates.output}\n${doc.output}`;
        };

        await run();
        const artifacts = [
          "rust/target/debug/cli",
          "rust/target/debug/libcore_lib.so",
          "rust/target/debug/libcore_lib.a",
          "rust/target/doc/cli/index.html",
        ];
        for (const artifact of artifacts) {
          expect({ artifact, exists: existsSync(join(workspace.root, artifact)) }).toEqual({
            artifact,
            exists: true,
          });
        }
        const before = modificationTimes(buildDirectory);
        expect(Object.keys(before).length).toBeGreaterThan(0);
        rmSync(join(workspace.root, "rust/target/debug/cli"));
        rmSync(join(workspace.root, "rust/target/debug/libcore_lib.so"));
        rmSync(join(workspace.root, "rust/target/debug/libcore_lib.a"));
        rmSync(join(workspace.root, "rust/target/doc"), { recursive: true });

        const output = await run();

        // Only the uncached fmt ran cargo again, one command for both crates.
        expect(taskCalls(workspace)).toEqual(["fmt -p cli -p core-lib"]);
        for (const task of ["cli:build", "core-lib:test", "cli:lint", "rust:doc"]) {
          expect(output).toMatch(new RegExp(`nx run ${task}\\s+${hit}`));
        }
        expect(output).not.toMatch(new RegExp(`nx run cli:fmt\\s+${hit}`));
        for (const artifact of artifacts) {
          expect({ artifact, exists: existsSync(join(workspace.root, artifact)) }).toEqual({
            artifact,
            exists: true,
          });
        }
        // Restoring wrote nothing into the build directory.
        expect(modificationTimes(buildDirectory)).toEqual(before);
        // No cache entry holds a file that only Cargo consumes.
        const cached = Object.keys(modificationTimes(join(workspace.root, ".nx", "cache")));
        expect(cached.filter((path) => /\.(rlib|rmeta|d)$|(^|\/)deps\//.test(path))).toEqual([]);
        expect(cached.some((path) => path.endsWith("rust/target/debug/cli"))).toBe(true);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );

  it.each<[string, string, (root: string) => Record<string, string>, string, string]>([
    [
      "two workspaces share one artifact directory",
      "scaffold:fmt-check",
      () => ({}),
      "shares Cargo's artifact directory target with",
      "To cache it, give each workspace an artifact directory of its own with build.target-dir in its .cargo/config.toml.",
    ],
  ])(
    "repeats the warning of graph creation in the output of a task, and init prints it, where %s",
    async (_case, task, env, warning, remedy) => {
      const workspace = FixtureWorkspace.create("two-workspaces", {
        ".cargo/config.toml": (text) =>
          task === "scaffold:fmt-check" ? '[build]\ntarget-dir = "target"\n' : (text ?? "# none\n"),
      });
      try {
        const result = await nx(workspace, ["run", task], env(workspace.root));
        expectStatus(result, 0);
        // The task's own output starts after its header; graph creation prints before it.
        const ownOutput = taskOutput(result.output, task);
        expect(ownOutput).toContain(warning);
        expect(ownOutput).toContain(remedy);

        workspace.reset({
          "nx.json": "{}\n",
          ".cargo/config.toml":
            task === "scaffold:fmt-check" ? '[build]\ntarget-dir = "target"\n' : "# none\n",
        });
        const init = await nx(workspace, ["g", "@convesoft/nx-rust:init"], env(workspace.root));
        expectStatus(init, 0);
        expect(init.output).toContain(warning);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails graph creation for a targetDefaults entry that caches a target where the plugin leaves it uncached in that project",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        "nx.json": (text) =>
          JSON.stringify({ ...JSON.parse(text), targetDefaults: { build: { cache: true } } }),
      });
      try {
        const env = { CARGO_TARGET_DIR: join(workspace.root, "..", "target-outside") };
        const result = await nx(workspace, ["run", "cli:build"], env);

        expectStatus(result, 1);
        expect(result.output).toContain(
          'The targetDefaults entry "build" in nx.json changes targets that nx-rust infers:',
        );
        expect(result.output).toContain(
          'It turns on caching for "build", which nx-rust leaves uncached',
        );
        expect(result.output).toContain("cli (rust/crates/cli/Cargo.toml)");
        expect(result.output).toContain('"@convesoft/nx-rust:cargo-outputs": {}');
        expect(taskCalls(workspace)).toEqual([]);
        // Where the plugin caches build, the same entry fails nothing.
        expectStatus(await nx(workspace, ["run", "cli:build"]), 0);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "caches build and doc where CARGO_BUILD_TARGET in the nx command's environment picks the triple, and restores what the run wrote",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes");
      try {
        const env = { CARGO_BUILD_TARGET: hostTriple() };
        await expectRestored(workspace, env, [hostTriple()]);
        expect(taskCalls(workspace)).toEqual([
          workspaceArgs("build").join(" "),
          "doc --no-deps --workspace",
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "rejects the profiles dev, test and bench on build and doc, naming what to use instead",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes");
      try {
        for (const [task, profile, instead, batch] of [
          ["cli:build", "dev", "Build with no profile", ""],
          ["cli:build", "test", "Build with no profile", ""],
          ["cli:build", "bench", "Build with the profile release", "--batch"],
          ["rust:doc", "bench", "Build with the profile release", ""],
        ]) {
          const result = await nx(workspace, [
            "run",
            task,
            `--profile=${profile}`,
            ...(batch === "" ? [] : [batch]),
          ]);
          expectStatus(result, 1, JSON.stringify({ task, profile }));
          expect(result.output).toContain(
            `${task}: the profile ${profile} puts cargo's artifacts in the folder of another profile`,
          );
          expect(result.output).toContain(instead);
        }
        expect(taskCalls(workspace)).toEqual([]);
        expectStatus(await nx(workspace, ["run", "cli:build", "--profile=release"]), 0);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "runs build every time where Cargo's configuration picks a triple whose folder the plugin cannot name, and fails a task that a project.json caches",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        "rust/.cargo/config.toml": '[build]\ntarget = "host-tuple"\n',
      });
      try {
        expectStatus(await nx(workspace, ["run", "cli:build"]), 0);
        const second = await nx(workspace, ["run", "cli:build"]);
        expectStatus(second, 0);
        expect(second.output).not.toMatch(new RegExp(hit));
        expect(second.output).toContain(
          'build.target in rust/.cargo/config.toml picks the target triple "host-tuple"',
        );
        expect(taskCalls(workspace)).toEqual([
          `build -p ${packageSpec(workspace.root, "rust", "cli")}`,
          `build -p ${packageSpec(workspace.root, "rust", "cli")}`,
        ]);

        // A project.json that caches build anyway fails the task before
        // cargo runs, saying why and what to do instead.
        writeFileSync(
          join(workspace.root, "rust/crates/cli/project.json"),
          JSON.stringify({ targets: { build: { cache: true } } }),
        );
        const cached = await nx(workspace, ["run", "cli:build"]);
        expectStatus(cached, 1);
        expect(cached.output).toContain(
          'leaves `build` uncached in this project, because build.target in rust/.cargo/config.toml picks the target triple "host-tuple"',
        );
        expect(cached.output).toContain("give the triple as the targetTriple option instead");
        expect(taskCalls(workspace)).toHaveLength(2);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

/** Every file below `path`, or the file itself, with its content, by path relative to it. */
function contents(path: string): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }
  if (statSync(path).isFile()) {
    return { ".": readFileSync(path).toString("base64") };
  }
  const files: Record<string, string> = {};
  for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      files[relative(path, file)] = readFileSync(file).toString("base64");
    }
  }
  return files;
}

/**
 * Runs `cli:build` and `rust:doc` in the folders of `triples`, deletes the
 * binary and the doc folders, runs them again, and expects Nx to restore
 * exactly what the first run wrote there, without cargo.
 */
async function expectRestored(
  workspace: FixtureWorkspace,
  env: Record<string, string>,
  triples: string[],
): Promise<void> {
  const tasks = ["run-many", "-t", "build", "doc", "-p", "cli", "rust"];
  const first = await nx(workspace, tasks, env);
  expectStatus(first, 0);
  const paths = triples.flatMap((triple) => [
    join(workspace.root, "rust/target", triple, "debug/cli"),
    join(workspace.root, "rust/target", triple, "doc"),
  ]);
  const written = paths.map((path) => ({ path, files: contents(path) }));
  for (const { path, files } of written) {
    expect({ path, files: Object.keys(files).length > 0 }).toEqual({ path, files: true });
    rmSync(path, { recursive: true });
  }
  const calls = taskCalls(workspace).length;
  const second = await nx(workspace, tasks, env);

  expectStatus(second, 0);
  for (const task of ["cli:build", "rust:doc"]) {
    expect(second.output).toMatch(new RegExp(`nx run ${task}\\s+${hit}`));
  }
  expect(taskCalls(workspace)).toHaveLength(calls);
  expect(paths.map((path) => ({ path, files: contents(path) }))).toEqual(written);
}

function hostTriple(): string {
  const { stdout } = spawnSync("rustc", ["-vV"], { env: testEnvironment(), encoding: "utf8" });
  const host = /^host: (.+)$/m.exec(stdout)?.[1];
  if (host === undefined) {
    throw new Error(`rustc -vV named no host triple:\n${stdout}`);
  }
  return host;
}

(pinnedToolchainBesideDefault() ? describe : describe.skip)(
  "a run with a compiler that a setting names",
  () => {
    /** `tools` in two-workspaces, changed to print the version of the compiler that built it. */
    const reportingCompiler: FileChanges = {
      "tools/build.rs": [
        "use std::process::Command;",
        "",
        "fn main() {",
        '    let rustc = std::env::var("RUSTC").unwrap();',
        '    let version = Command::new(rustc).arg("-V").output().unwrap().stdout;',
        "    let version = String::from_utf8(version).unwrap();",
        '    println!("cargo:rustc-env=BUILT_BY={}", version.trim());',
        "}",
        "",
      ].join("\n"),
      "tools/src/main.rs": 'fn main() {\n    println!("{}", env!("BUILT_BY"));\n}\n',
    };
    const binary = (workspace: FixtureWorkspace) =>
      join(workspace.root, "tools", "target", "debug", "tools");
    const builtBy = (workspace: FixtureWorkspace) =>
      spawnSync(binary(workspace), { encoding: "utf8" }).stdout.trim();

    /**
     * Runs `tools:build`, applies `change` and deletes the binary, runs the
     * task again and expects it to have been built anew, not restored, by
     * the compiler that `expected` names, and by `old` the first time.
     * The caller checks that both runs called cargo.
     */
    async function expectBuiltAgain(
      workspace: FixtureWorkspace,
      env: Record<string, string>,
      change: () => void,
      old: string,
      expected: () => string,
    ): Promise<void> {
      const first = await nx(workspace, ["run", "tools:build"], env);
      expectStatus(first, 0);
      expect(builtBy(workspace)).toBe(old);
      change();
      rmSync(binary(workspace));

      const second = await nx(workspace, ["run", "tools:build"], env);

      expectStatus(second, 0);
      expect(second.output).not.toMatch(new RegExp(`nx run tools:build\\s+${hit}`));
      expect(builtBy(workspace)).toBe(expected());
    }

    it(
      "builds with the new compiler, and restores nothing, after the compiler at the path that RUSTC names is replaced",
      async () => {
        const links = CompilerLinks.create(pinnedToolchain);
        const workspace = FixtureWorkspace.create("two-workspaces", reportingCompiler);
        try {
          const old = programVersion(links.rustc);
          await expectBuiltAgain(
            workspace,
            { RUSTC: links.rustc },
            () => links.point(),
            old,
            () => programVersion(links.rustc),
          );
          expect(programVersion(links.rustc)).not.toBe(old);
          expect(taskCalls(workspace)).toEqual([
            workspaceArgs("build", [], false, "{workspaceRoot}/tools/target").join(" "),
            workspaceArgs("build", [], false, "{workspaceRoot}/tools/target").join(" "),
          ]);
        } finally {
          workspace.remove();
          links.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  },
);
