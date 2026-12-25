import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  applyFileChanges,
  Env,
  expectStatus,
  FileChanges,
  FixtureName,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  LocalRegistry,
  lockfileCalls,
  pluginWorkers,
  pnpmLockfile,
  runNx,
  taskCalls,
  testEnvironment,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Lockfile task and digest checks with Cargo and Nx. The external
// crates come from a local registry (lockfile-keys.spec.ts).

let registry: LocalRegistry;
/** The environment of every command: the registry's Cargo home. */
const env: Env = {};

beforeAll(() => {
  registry = LocalRegistry.create([
    // value() tells a test which version cargo built.
    { name: "zzlib", version: "1.0.0", source: 'pub fn value() -> &\'static str { "1.0.0" }\n' },
    { name: "zzlib", version: "1.0.1", source: 'pub fn value() -> &\'static str { "1.0.1" }\n' },
    { name: "yylib", version: "1.0.0" },
    { name: "yylib", version: "1.0.1" },
  ]);
  env.CARGO_HOME = registry.cargoHome;
}, HARNESS_TIMEOUT);

afterAll(() => registry?.remove());

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

function restored(output: string, task: string): boolean {
  return new RegExp(`nx run ${task}\\s+${hit}`).test(output);
}

/** The tasks that ran, by the cargo calls they made, as `<cwd>: <args>`, sorted. */
function ran(workspace: FixtureWorkspace): string[] {
  return taskCalls(workspace)
    .map((call) => withoutRunner(`${call.cwd}: ${call.args.join(" ")}`))
    .sort();
}

/** The check of the whole workspace in `folder` that a group of check tasks shares. */
const checkAll = (folder = "rust") => `${folder}: ${workspaceArgs("check").join(" ")}`;

/** A change that adds dependency lines to a manifest's `[dependencies]`, which it may lack. */
function dependencies(...lines: string[]): (manifest: string | undefined) => string {
  return (manifest = "") =>
    manifest.includes("\n[dependencies]\n")
      ? manifest.replace("\n[dependencies]\n", `\n[dependencies]\n${lines.join("\n")}\n`)
      : `${manifest}\n[dependencies]\n${lines.join("\n")}\n`;
}

/** Runs cargo in a folder of the workspace, with the registry's Cargo home and nothing logged. */
function cargo(workspace: FixtureWorkspace, folder: string, ...args: string[]): void {
  execFileSync("cargo", args, {
    cwd: join(workspace.root, folder),
    env: testEnvironment(env),
    stdio: "pipe",
  });
}

function read(workspace: FixtureWorkspace, path: string): string {
  return readFileSync(join(workspace.root, path), "utf8");
}

/** Runs Nx with the registry's Cargo home, after forgetting the logged cargo calls. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  extra: Env = {},
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args, { ...env, ...extra });
}

/** A copy of `fixture` whose `Cargo.lock` cargo has brought up to date with the changes. */
async function locked(
  fixture: FixtureName,
  files: FileChanges,
  folders: string[],
): Promise<FixtureWorkspace> {
  const workspace = FixtureWorkspace.create(fixture, files);
  for (const folder of folders) {
    cargo(workspace, folder, "generate-lockfile");
    // The index is fetched; the second call needs no fetch.
    cargo(workspace, folder, "update", "-p", "zzlib", "--precise", "1.0.0", "--offline");
  }
  return workspace;
}

/** subfolder-workspace with model on zzlib and testkit on yylib, both locked. */
function subfolder(): Promise<FixtureWorkspace> {
  return locked(
    "subfolder-workspace",
    {
      "rust/crates/model/Cargo.toml": dependencies('zzlib = "1"'),
      "rust/crates/testkit/Cargo.toml": dependencies('yylib = "1"'),
    },
    ["rust"],
  );
}

/** Runs git in the workspace with an identity of its own and no signing, and expects it to pass. */
function git(workspace: FixtureWorkspace, ...args: string[]): void {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=nx-rust",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: workspace.root, encoding: "utf8" },
  );
  expectStatus(result, 0, `git ${args.join(" ")}`);
}

/** Commits every file that Git does not ignore, in a repository that the first call creates. */
function commitAll(workspace: FixtureWorkspace, message: string): void {
  if (!existsSync(join(workspace.root, ".git"))) {
    git(workspace, "init", "--quiet");
  }
  git(workspace, "add", "--all");
  git(workspace, "commit", "--quiet", "--message", message);
}

describe("the lockfile task", () => {
  // @mara verifies ADR-LOCKFILE-TASK
  it(
    "runs once per run, in the workspace root, before any other cargo call, also after nx reset, and leaves a current lockfile as it is",
    async () => {
      const workspace = await subfolder();
      try {
        const lockfile = read(workspace, "rust/Cargo.lock");
        for (const extra of [{}, { NX_RUST_LOCKED: "true" }]) {
          const run = await nx(workspace, ["run-many", "-t", "test", "check"], extra);

          expectStatus(run, 0);
          const calls = workspace.cargoCalls().filter((call) => call.args[0] !== "metadata");
          expect(calls[0]).toEqual({
            cwd: "rust",
            args: ["update", "--workspace", ...(extra.NX_RUST_LOCKED ? ["--locked"] : [])],
          });
          expect(lockfileCalls(workspace)).toHaveLength(1);
          expect(read(workspace, "rust/Cargo.lock")).toBe(lockfile);
        }
        expectStatus(await nx(workspace, ["reset"]), 0);
        const afterReset = await nx(workspace, ["run", "api:test"]);
        expectStatus(afterReset, 0);
        expect(lockfileCalls(workspace)).toEqual([
          { cwd: "rust", args: ["update", "--workspace"] },
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each([
    [
      "a manifest edited so that the lockfile is stale",
      "edited",
      // model shares zzlib with codegen, and api depends on both. Under the
      // workspace-build strategy every member's key also holds codegen's
      // manifest, so testkit runs too.
      ["api", "codegen", "model", "testkit"],
    ],
  ])(
    "updates or creates the lockfile with %s as cargo build would, and runs the crates whose dependencies changed",
    async (_case, change, running) => {
      const workspace = await subfolder();
      const plain = await subfolder();
      try {
        expectStatus(await nx(workspace, ["run-many", "-t", "check"]), 0);
        const stale = (copy: FixtureWorkspace) =>
          change === "edited"
            ? applyFileChanges(copy.root, {
                "rust/crates/codegen/Cargo.toml": dependencies('zzlib = "=1.0.1"'),
              })
            : rmSync(join(copy.root, "rust", "Cargo.lock"));
        stale(workspace);
        stale(plain);
        cargo(plain, "rust", "build", "--workspace");

        const run = await nx(workspace, ["run-many", "-t", "check"]);

        expectStatus(run, 0);
        expect(read(workspace, "rust/Cargo.lock")).toBe(read(plain, "rust/Cargo.lock"));
        // The tasks that run share one check of the whole workspace.
        expect(ran(workspace)).toEqual(running.length === 0 ? [] : [checkAll()]);
        for (const crate of ["api", "codegen", "model", "testkit"]) {
          expect({ crate, restored: restored(run.output, `${crate}:check`) }).toEqual({
            crate,
            restored: !running.includes(crate),
          });
        }
      } finally {
        workspace.remove();
        plain.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each([["stale", "edited"]])(
    "fails in locked mode with cargo's message on a %s lockfile, changes nothing and runs no crate task",
    async (_case, change) => {
      const workspace = await subfolder();
      try {
        if (change === "edited") {
          applyFileChanges(workspace.root, {
            "rust/crates/codegen/Cargo.toml": dependencies('zzlib = "=1.0.1"'),
          });
        } else {
          rmSync(join(workspace.root, "rust", "Cargo.lock"));
        }
        const before = existsSync(join(workspace.root, "rust", "Cargo.lock"))
          ? read(workspace, "rust/Cargo.lock")
          : undefined;

        const run = await nx(workspace, ["run-many", "-t", "check", "test"], {
          NX_RUST_LOCKED: "true",
        });

        expectStatus(run, 1);
        expect(run.output).toMatch(/--locked/);
        expect(run.output).toContain("Cargo.lock");
        // Cargo's message says what to do.
        expect(run.output).toContain("remove the --locked flag");
        expect(run.output).toContain("rust:lockfile");
        expect(lockfileCalls(workspace)).toEqual([
          { cwd: "rust", args: ["update", "--workspace", "--locked"] },
        ]);
        expect(taskCalls(workspace)).toEqual([]);
        expect(
          existsSync(join(workspace.root, "rust", "Cargo.lock"))
            ? read(workspace, "rust/Cargo.lock")
            : undefined,
        ).toBe(before);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("nx affected after a change to Cargo.lock", () => {
  // @mara verifies REQ-EXTERNAL-DEPS
  // @mara verifies ADR-LOCKFILE-TASK
  it.each<[string, Env]>([["without the daemon", pluginWorkers]])(
    "selects the cached targets of that workspace's crates and none of the other workspace, and runs them all under the workspace-build strategy, %s",
    async (_case, daemon) => {
      // app, in the workspace at the root, depends on util and on zzlib;
      // tools and scaffold form the other workspace.
      const workspace = await locked(
        "two-workspaces",
        {
          "crates/app/Cargo.toml": dependencies('zzlib = "1"'),
          "tools/scaffold/Cargo.toml": dependencies('zzlib = "1"'),
          ".gitignore": "node_modules/\n.nx/\ntarget/\n",
        },
        [".", "tools"],
      );
      try {
        commitAll(workspace, "The fixture");
        expectStatus(await nx(workspace, ["run-many", "-t", "test"], daemon), 0);
        cargo(workspace, ".", "update", "-p", "zzlib", "--precise", "1.0.1");
        commitAll(workspace, "Bump zzlib");

        const run = await nx(
          workspace,
          ["affected", "-t", "test", "--base=HEAD~1", "--head=HEAD"],
          daemon,
        );

        expectStatus(run, 0);
        expect(run.output).toContain("nx run cargo-workspace:lockfile");
        for (const task of ["app:test", "util:test"]) {
          expect(run.output).toContain(`nx run ${task}`);
        }
        for (const task of ["tools:test", "scaffold:test", "tools:lockfile"]) {
          expect(run.output).not.toContain(`nx run ${task}`);
        }
        // util does not reach zzlib, but its key holds app's digest.
        expect(ran(workspace)).toEqual(
          workspaceTestSteps()
            .map((step) => `.: ${step}`)
            .sort(),
        );
        expect(restored(run.output, "util:test")).toBe(false);
      } finally {
        if (daemon.NX_DAEMON === "true") {
          await workspace.nx(["daemon", "--stop"], { ...env, ...daemon });
        }
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("nx affected after a change to the JS lockfile", () => {
  // two-workspaces has a workspace at the repository root, whose workspace
  // project cargo-workspace lies there, and one in tools/. By workspace
  // folder: the test tasks of its crates and its lockfile task.
  const workspaces: Record<string, { tests: string[]; lockfile: string }> = {
    ".": { tests: ["app:test", "util:test"], lockfile: "cargo-workspace:lockfile" },
    tools: { tests: ["scaffold:test", "tools:test"], lockfile: "tools:lockfile" },
  };
  const tasksOf = (folders: string[]) =>
    folders.flatMap((folder) => [...workspaces[folder].tests, workspaces[folder].lockfile]).sort();

  /**
   * A root package.json and a pnpm lockfile, as in a repository that installs
   * JS packages: with the plugin's package at `version`, for which Nx then
   * has a node, or without it for `null`. `leftPad` is the integrity of
   * left-pad, which the plugin does not depend on.
   */
  function jsPackages(version: string | null, leftPad?: string): FileChanges {
    return {
      "package.json": JSON.stringify({
        name: "repo",
        private: true,
        devDependencies: {
          ...(version === null ? {} : { "@convesoft/nx-rust": version }),
          "left-pad": "1.3.0",
        },
      }),
      "pnpm-lock.yaml": pnpmLockfile(version, { leftPad }),
      "node_modules/.modules.yaml": "{}\n",
    };
  }

  /** Sets projectsAffectedByDependencyUpdates of Nx's JS plugin to auto in nx.json. */
  const auto: FileChanges = {
    "nx.json": (text) =>
      JSON.stringify({
        ...JSON.parse(text ?? "{}"),
        pluginsConfig: { "@nx/js": { projectsAffectedByDependencyUpdates: "auto" } },
      }),
  };

  /** The tasks that a run with static output started or restored, sorted. */
  function tasksIn(output: string): string[] {
    return [...output.matchAll(/^> nx run (\S+)/gm)].map((match) => match[1]).sort();
  }

  it.each<[string, string | null, "auto" | undefined, string[]]>([
    [
      "every Rust task where the Rust targets name the plugin's package, under Nx's default projectsAffectedByDependencyUpdates of all",
      "0.0.1",
      undefined,
      [".", "tools"],
    ],
  ])(
    "selects %s, restores the crate tasks and runs the lockfile tasks",
    async (_case, version, setting, selected) => {
      const workspace = FixtureWorkspace.create(
        "two-workspaces",
        { ".gitignore": "node_modules/\n.nx/\ntarget/\n" },
        setting === "auto" ? auto : {},
        jsPackages(version),
      );
      try {
        // The premise: whether the Rust targets name the plugin's package.
        const plugin = version === null ? [] : ["@convesoft/nx-rust"];
        const { projects } = await workspace.graph();
        for (const task of tasksOf([".", "tools"])) {
          const [project, target] = task.split(":");
          expect({ task, inputs: projects[project].targets?.[target].inputs }).toEqual({
            task,
            inputs: expect.arrayContaining([{ externalDependencies: plugin }]),
          });
        }
        commitAll(workspace, "The fixture");
        const first = await nx(workspace, ["run-many", "-t", "test"]);
        expectStatus(first, 0);
        expect(tasksIn(first.output)).toEqual(tasksOf([".", "tools"]));
        // A commit that changes only the integrity of left-pad in pnpm-lock.yaml.
        applyFileChanges(workspace.root, jsPackages(version, `sha512-${"9".repeat(86)}==`));
        commitAll(workspace, "Update left-pad");

        const run = await nx(workspace, ["affected", "-t", "test", "--base=HEAD~1", "--head=HEAD"]);

        expectStatus(run, 0);
        expect(tasksIn(run.output)).toEqual(tasksOf(selected));
        for (const task of selected.flatMap((folder) => workspaces[folder].tests)) {
          expect({ task, restored: restored(run.output, task) }).toEqual({ task, restored: true });
        }
        expect(ran(workspace)).toEqual([]);
        // The lockfile tasks are not cached, and run with a current lockfile.
        expect(
          lockfileCalls(workspace)
            .map((call) => call.cwd)
            .sort(),
        ).toEqual(selected);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("the check after cargo's call", () => {
  it.each<[string, string[]]>([["", []]])(
    "fails a task before cargo runs where a project.json takes away its dependency on the lockfile task%s",
    async (_case, flags) => {
      const workspace = await subfolder();
      try {
        applyFileChanges(workspace.root, {
          "rust/crates/model/project.json": JSON.stringify({
            targets: { check: { dependsOn: [] } },
          }),
        });

        const run = await nx(workspace, ["run", "model:check", ...flags]);

        expectStatus(run, 1);
        expect(run.output).toContain(
          "model:check: this task does not depend on the lockfile task of its Cargo workspace, in rust, so its cache key holds no digest",
        );
        expect(run.output).toContain(
          "Make sure that the workspace's folder is an Nx project with the plugin's lockfile target, and that no configuration replaces the dependsOn of model:check: run `nx show target model:check --json` and look under `sourceMap` for the file and entry.",
        );
        expect(ran(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("a run that excludes task dependencies", () => {
  it.each<[string, Env]>([["without the daemon", pluginWorkers]])(
    "runs every cached crate task that depends on the lockfile task, also with the files of an earlier run, and a normal run then restores its own results, %s",
    async (_case, daemon) => {
      const workspace = await subfolder();
      try {
        const first = await nx(workspace, ["run-many", "-t", "check", "-p", "model"], daemon);
        expectStatus(first, 0);
        expect(ran(workspace)).toEqual([checkAll()]);

        for (const flag of [
          ["run", "model:check", "--exclude-task-dependencies"],
          ["run-many", "-t", "check", "-p", "model", "--excludeTaskDependencies"],
        ]) {
          const run = await nx(workspace, flag, daemon);

          expectStatus(run, 0, flag.join(" "));
          expect({ flag, ran: ran(workspace) }).toEqual({
            flag,
            ran: [checkAll()],
          });
          expect(lockfileCalls(workspace)).toEqual([]);
        }
        // After a change to Cargo.lock that model's files do not show.
        cargo(workspace, "rust", "update", "-p", "zzlib", "--precise", "1.0.1");
        const excluded = await nx(
          workspace,
          ["run", "model:check", "--exclude-task-dependencies"],
          daemon,
        );
        expect(ran(workspace)).toEqual([checkAll()]);
        expectStatus(excluded, 0);
        cargo(workspace, "rust", "update", "-p", "zzlib", "--precise", "1.0.0");

        // A normal run restores the first one.
        const normal = await nx(workspace, ["run", "model:check"], daemon);
        expectStatus(normal, 0);
        expect(restored(normal.output, "model:check")).toBe(true);
        expect(lockfileCalls(workspace)).toHaveLength(1);
      } finally {
        if (daemon.NX_DAEMON === "true") {
          await workspace.nx(["daemon", "--stop"], { ...env, ...daemon });
        }
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});
