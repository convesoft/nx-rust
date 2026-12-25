import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  runNx,
  taskCalls as harnessTaskCalls,
} from "./harness";

// Run Nx with a cached build or doc whose folders move after
// Nx has declared its outputs: an artifact directory that a Cargo
// configuration file outside the repository moves under the Nx daemon
// (nxr-3tf0pz), one that a dotenv file that Nx loads only for the task moves
// (nxr-phcg8v), and a targetTriple option whose
// folder cargo names otherwise (nxr-qdedbc). caching-runs.spec.ts checks the
// same for the triples that Cargo's configuration picks.

/** How Nx marks a task that it restored from the cache, with or without copying outputs. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

/** The arguments of the cargo calls of tasks that build, without `cargo metadata`, sorted. */
function taskCalls(workspace: FixtureWorkspace): string[] {
  return harnessTaskCalls(workspace)
    .map((call) => call.args.join(" "))
    .sort();
}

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

/** A change that appends `lines` to a file. */
const appended =
  (lines: string) =>
  (text: string | undefined): string =>
    `${text ?? ""}${lines}`;

/**
 * Runs `cli:build` and `rust:doc`, deletes the binary and the doc folder
 * that they wrote in `directory`, relative to the repository, runs them
 * again, and expects Nx to restore exactly what the first run wrote there,
 * without cargo.
 */
async function expectRestored(
  workspace: FixtureWorkspace,
  env: Record<string, string>,
  directory: string,
): Promise<void> {
  const tasks = ["run-many", "-t", "build", "doc", "-p", "cli", "rust"];
  const first = await runNx(workspace, tasks, env);
  expectStatus(first, 0);
  const paths = [
    join(workspace.root, directory, "debug/cli"),
    join(workspace.root, directory, "doc"),
  ];
  const written = paths.map((path) => ({ path, files: contents(path) }));
  for (const { path, files } of written) {
    expect({ path, files: Object.keys(files).length > 0 }).toEqual({ path, files: true });
    rmSync(path, { recursive: true });
  }
  const calls = taskCalls(workspace).length;
  const second = await runNx(workspace, tasks, env);

  expectStatus(second, 0);
  for (const task of ["cli:build", "rust:doc"]) {
    expect(second.output).toMatch(new RegExp(`nx run ${task}\\s+${hit}`));
  }
  expect(taskCalls(workspace)).toHaveLength(calls);
  expect(paths.map((path) => ({ path, files: contents(path) }))).toEqual(written);
}

/** The end of the messages that stop a task before cargo builds. */
const notRun = "The task does not run, so that Nx stores no result for it.";

describe("a cached build or doc whose artifact directory moves after graph creation", () => {
  // @mara verifies REQ-CACHE-OUTPUTS
  it.each<[string, string, (root: string) => string, string, string, boolean]>([
    [
      "CARGO_TARGET_DIR in the workspace folder's .env",
      "rust/.env",
      () => "CARGO_TARGET_DIR=out\n",
      "rust:doc",
      'CARGO_TARGET_DIR is "out"',
      false,
    ],
  ])(
    "fails before cargo builds where %s moves the artifact directory, naming both folders",
    async (_case, dotenv, content, task, variable, checkControl) => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        ".gitignore": appended(".env*\n/rust/out/\n"),
        "rust/crates/cli/Cargo.toml": appended(
          '\n[package.metadata.nx.targets.build.configurations.fast]\nprofile = "release"\n',
        ),
      });
      try {
        mkdirSync(join(workspace.root, "..", "other-home"));
        writeFileSync(
          join(workspace.root, "..", "other-home", "config.toml"),
          `[build]\ntarget-dir = "${join(workspace.root, "rust/out")}"\n`,
        );
        writeFileSync(join(workspace.root, dotenv), content(workspace.root));
        const [project, target] = task.split(":");
        const run = await runNx(workspace, ["run", task]);

        expectStatus(run, 1);
        expect(run.output).toContain(
          `${project}:${target}: cargo puts the artifacts of this run of the cached ${target} in rust/out, but its outputs name the artifact directory rust/target: ${variable}`,
        );
        expect(run.output).toContain(
          "A variable that only a dotenv file of the task sets, such as a .env file in the crate's or the workspace's folder or a root .env.build, .env.doc or .env.<configuration>, is unknown when Nx creates the graph.",
        );
        expect(run.output).toContain(
          `${notRun} Set the variable in the environment of the nx command or in the repository's root .env file, or set the folder as build.target-dir in a .cargo/config.toml of the workspace instead.`,
        );
        expect(taskCalls(workspace)).toEqual([]);
        expect(existsSync(join(workspace.root, "rust/out"))).toBe(false);

        // Positive control: without the file, cargo runs and is logged.
        for (const runControl of checkControl ? [true] : []) {
          expect(runControl).toBe(true);
          rmSync(join(workspace.root, dotenv));
          expectStatus(await runNx(workspace, ["run", task]), 0);
          expect(taskCalls(workspace)).toHaveLength(1);
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-CACHE-OUTPUTS
  it(
    "caches build and doc in the folder that the repository's root .env names, which graph creation sees",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        ".env": "CARGO_TARGET_DIR=out\n",
        ".gitignore": appended("/rust/out/\n"),
      });
      try {
        await expectRestored(workspace, {}, "rust/out");
        expect(existsSync(join(workspace.root, "rust/target"))).toBe(false);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
