import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cargoMetadataOf } from "../src/graph/collisions";
import { warningsDigest, warningsInputName } from "../src/graph/warnings";
import {
  compareCacheKeys,
  Env,
  expectStatus,
  FileChanges,
  FixtureGraph,
  FixtureName,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  runNx,
  taskCalls,
  TaskHash,
  taskOutput,
} from "./harness";

// Each project's warnings reach its tasks' keys through a
// digest in a named input, so that a task prints the warnings of the graph
// that the command uses, whether it runs or is restored from the cache.

/** The root manifest of patched-workspaces without its [patch] of model, as redirections.spec.ts writes it. */
const withoutModelPatch: FileChanges = {
  "rust/Cargo.toml": (manifest) => manifest.replace(/^model = .*\n/m, ""),
};

/** The start of the warning about Cargo's directory of rust inside the repository. */
const unignoredWarning =
  "nx-rust: rust/target, Cargo's build and artifact directory of the Cargo workspace in rust, lies inside the repository";

/**
 * cross-workspace-path where model is no member of the workspace whose
 * folder holds it and has no project, so that cargo refuses its report:
 * server warns with cargo's message, which names files of the repository
 * by their absolute paths.
 */
const unreportedPathDependency: FileChanges = {
  "shared/Cargo.toml": (manifest) => manifest.replace(/members = \[[^\]]*\]/, "members = []"),
  "nx.json": (current) => {
    const nxJson = JSON.parse(current ?? "{}");
    nxJson.plugins = (nxJson.plugins ?? []).map((entry: string | { plugin: string }) =>
      typeof entry === "string"
        ? { plugin: entry, exclude: ["shared/**"] }
        : { ...entry, exclude: ["shared/**"] },
    );
    return JSON.stringify(nxJson);
  },
};

/** The manifest of the crate p, with `package.workspace` naming `workspace` if given. */
const crateP = (workspace?: string) =>
  `[package]\nname = "p"\nversion = "0.1.0"\nedition = "2024"\n${workspace === undefined ? "" : `workspace = "${workspace}"\n`}`;

/**
 * cross-workspace-path where server depends on extra/p/x, a crate in the
 * folder of the crate p, and the plugin gives neither a project. Where p
 * names a missing folder in package.workspace, cargo refuses x's report and
 * builds x all the same, so server warns. p's
 * manifest is no input of server's tasks.
 */
const belowCrateP: FileChanges = {
  "backend/crates/server/Cargo.toml": (manifest) =>
    `${manifest}x = { path = "../../../extra/p/x" }\n`,
  "extra/p/Cargo.toml": crateP(),
  "extra/p/src/lib.rs": "",
  "extra/p/x/Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2024"\n',
  "extra/p/x/src/lib.rs": "",
  "nx.json": (current) => {
    const nxJson = JSON.parse(current ?? "{}");
    nxJson.plugins = (nxJson.plugins ?? []).map((entry: string | { plugin: string }) =>
      typeof entry === "string"
        ? { plugin: entry, exclude: ["extra/**"] }
        : { ...entry, exclude: ["extra/**"] },
    );
    return JSON.stringify(nxJson);
  },
};

/** The warnings in a project's metadata, which its tasks print. */
function warningsOf(graph: FixtureGraph, project: string): string[] {
  return cargoMetadataOf(graph.projects[project])?.warnings ?? [];
}

/** The ids of every task of the graph. */
function allTasks(graph: FixtureGraph): string[] {
  return Object.entries(graph.projects)
    .flatMap(([name, project]) => Object.keys(project.targets ?? {}).map((t) => `${name}:${t}`))
    .sort();
}

/** The inputs whose hashes differ between two hashes of one task. */
function changedInputs(before: TaskHash, after: TaskHash): string[] {
  const nodes = (hash: TaskHash) => (hash.details.nodes ?? {}) as Record<string, string>;
  const keys = new Set([...Object.keys(nodes(before)), ...Object.keys(nodes(after))]);
  return [...keys].filter((key) => nodes(before)[key] !== nodes(after)[key]).sort();
}

/** Runs `task`, api:fmt-check by default, and says whether it ran cargo and printed `warning`. */
async function fmtCheck(
  workspace: FixtureWorkspace,
  env: Env,
  warning: string,
  task = "api:fmt-check",
) {
  const calls = taskCalls(workspace).length;
  const { status, output } = await runNx(workspace, ["run", task], env);
  expectStatus({ status, output }, 0);
  return { ran: taskCalls(workspace).length > calls, warned: output.includes(warning) };
}

/**
 * Runs `task`, api:fmt-check by default, in the states of one cause and
 * returns what the task did in each ({@link followsTheCause}).
 */
async function stepsOfCause(
  workspace: FixtureWorkspace,
  env: Env,
  warning: string,
  cause: { add: () => void; remove: () => void },
  task = "api:fmt-check",
): Promise<{ ran: boolean; warned: boolean }[]> {
  const steps: { ran: boolean; warned: boolean }[] = [];
  const step = async (change?: () => void) => {
    change?.();
    steps.push(await fmtCheck(workspace, env, warning, task));
  };
  await step(cause.remove);
  await step(cause.add);
  await step();
  await step(cause.remove);
  const reset = await runNx(workspace, ["reset"], env);
  if (reset.status !== 0) {
    throw new Error(`nx reset failed:\n${reset.output}`);
  }
  await step(cause.add);
  await step(cause.remove);
  await step();
  await step(cause.add);
  return steps;
}

/**
 * What the task does in the states of {@link stepsOfCause}: cached without
 * the warning, adding the cause makes it run and warn, and a hit replays
 * the warning; removing the cause gives the key without the warning again,
 * whose result from before comes back without it. After `nx reset`, with
 * the cause there from the start, removing it makes the task run without
 * the warning, and adding it again restores the result with the warning.
 */
const followsTheCause = [
  { ran: true, warned: false },
  { ran: true, warned: true },
  { ran: false, warned: true },
  { ran: false, warned: false },
  { ran: true, warned: true },
  { ran: true, warned: false },
  { ran: false, warned: false },
  { ran: false, warned: true },
];

describe("the digest of a project's warnings", () => {
  it("writes the paths inside the repository relative to its root, so that two checkouts get one digest", () => {
    const message = (root: string) =>
      `nx-rust: \`cargo metadata\` failed for ${root}/shared/crates/model/Cargo.toml in ${root}: error.`;

    expect(warningsDigest([message("/work/a/repo")], "/work/a/repo")).toBe(
      warningsDigest([message("/home/b/checkout")], "/home/b/checkout"),
    );
    expect(warningsDigest([message("/work/a/repo")], "/work/a/repo")).toBe(
      warningsDigest(
        ["nx-rust: `cargo metadata` failed for shared/crates/model/Cargo.toml in .: error."],
        "/elsewhere",
      ),
    );
  });
});

describe("the named input of a project's warnings", () => {
  it.each<FixtureName>(["two-workspaces"])(
    "is absent from the projects of %s, which have no warnings, so that their keys stay as they are without it",
    async (fixture) => {
      const workspace = FixtureWorkspace.create(fixture);
      try {
        const graph = await workspace.graph();

        for (const [name, project] of Object.entries(graph.projects)) {
          expect({ name, warnings: warningsOf(graph, name) }).toEqual({ name, warnings: [] });
          expect({ name, inputs: Object.keys(project.namedInputs ?? {}) }).toEqual({
            name,
            inputs: ["default"],
          });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "holds the digest of the warnings that the project's tasks print, and only on projects that have warnings",
    async () => {
      const workspace = FixtureWorkspace.create("cross-workspace-path", unreportedPathDependency);
      try {
        const graph = await workspace.graph();
        const warnings = warningsOf(graph, "server");

        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(join(workspace.root, "shared"));
        expect(graph.projects.server.namedInputs?.[warningsInputName]).toEqual([
          { runtime: `echo ${warningsDigest(warnings, workspace.root)}` },
        ]);
        for (const [name, project] of Object.entries(graph.projects).filter(
          ([n]) => n !== "server",
        )) {
          expect({ name, inputs: Object.keys(project.namedInputs ?? {}) }).toEqual({
            name,
            inputs: ["default"],
          });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("the keys of a project's tasks", () => {
  it(
    "change with the project's warnings, through the project's configuration",
    async () => {
      // Without target/ in .gitignore, every project of rust warns about
      // rust/target. Nx hashes .gitignore into every key itself.
      const outcomes = await compareCacheKeys({
        change: "a .gitignore that leaves rust/target to Nx",
        fixture: "patched-workspaces",
        base: { files: withoutModelPatch },
        after: { files: { ".gitignore": "" } },
        keys: { "api:fmt-check": "must differ", "model:fmt-check": "must differ" },
      });

      for (const { task, before, after, holds } of outcomes) {
        expect({ task, holds }).toEqual({ task, holds: true });
        expect({ task, changed: changedInputs(before, after) }).toEqual({
          task,
          changed: expect.arrayContaining([`${task.split(":")[0]}:ProjectConfiguration`]),
        });
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-INPUT-FILES
  it(
    "change with a [patch] that the Cargo home's configuration adds only through the edges it gives, not through its warning",
    async () => {
      const cargoHome = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cargo-home-"));
      try {
        const config = join(cargoHome, "config.toml");
        const outcomes = await compareCacheKeys({
          change: "a [patch] of model in the Cargo home's config.toml",
          fixture: "patched-workspaces",
          base: { files: withoutModelPatch, env: { CARGO_HOME: cargoHome } },
          before: { prepare: () => rmSync(config, { force: true }) },
          after: {
            prepare: (workspace) =>
              writeFileSync(
                config,
                `[patch.crates-io]\nmodel = { path = "${workspace.root}/rust/crates/model" }\n`,
              ),
          },
          // api gets an edge to model; plain and types use no redirected
          // crate, and the warning about the file reaches no key.
          keys: {
            "api:check": "must differ",
            "plain:check": "must not differ",
            "plain:fmt-check": "must not differ",
            "types:fmt-check": "must not differ",
            "rust:lockfile": "must not differ",
          },
        });

        for (const { task, holds } of outcomes) {
          expect({ task, holds }).toEqual({ task, holds: true });
        }
      } finally {
        rmSync(cargoHome, { recursive: true, force: true });
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "change with the warning about a path dependency whose report cargo refuses, through the project's configuration alone",
    async () => {
      const outcomes = await compareCacheKeys({
        change: "a missing folder in package.workspace of the crate above a path dependency",
        fixture: "cross-workspace-path",
        base: { files: belowCrateP },
        after: { files: { "extra/p/Cargo.toml": crateP("../missing") } },
        keys: { "server:fmt-check": "must differ", "server:build": "must differ" },
      });

      for (const { task, before, after, holds } of outcomes) {
        expect({ task, holds }).toEqual({ task, holds: true });
        expect({ task, changed: changedInputs(before, after) }).toEqual({
          task,
          changed: ["server:ProjectConfiguration"],
        });
      }
    },
    HARNESS_TIMEOUT,
  );

  const makeLink = (root: string) => {
    mkdirSync(join(root, "deep", "child"), { recursive: true });
    symlinkSync("../deep/child", join(root, "rust", "link"));
  };

  // Each case: whether the projects warn, whether the warnings' texts differ
  // between the checkouts, and what to do in a checkout once it exists.
  // Every row has all six values: Jest would take a missing last one for a
  // done callback.
  it.each<[string, FixtureName, FileChanges, boolean, boolean, ((root: string) => void) | null]>([
    [
      "with a warning that names files of the repository by their absolute paths",
      "cross-workspace-path",
      unreportedPathDependency,
      true,
      true,
      null,
    ],
  ])(
    "are the same in two checkouts of one repository in different folders, %s",
    async (_case, fixture, files, warns, textsDiffer, prepare) => {
      // The third case: an artifact directory outside the repository, named
      // by its absolute path, which is the same for both checkouts.
      const outside =
        _case.includes("outside") &&
        mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "shared-target-"));
      const env: Env = outside ? { CARGO_TARGET_DIR: outside } : {};
      const first = FixtureWorkspace.create(fixture, files);
      const second = FixtureWorkspace.create(fixture, files);
      try {
        prepare?.(first.root);
        prepare?.(second.root);
        expect(first.root).not.toBe(second.root);
        const graphs = [await first.graph(env), await second.graph(env)];
        const warnings = graphs.map((graph) =>
          Object.keys(graph.projects).flatMap((name) => warningsOf(graph, name)),
        );
        expect(warnings.map((list) => list.length > 0)).toEqual([warns, warns]);
        // Where the texts differ, the digests still agree.
        expect(JSON.stringify(warnings[0]) !== JSON.stringify(warnings[1])).toBe(textsDiffer);
        expect(
          warnings[0].some((warning) =>
            warning.includes(`(reached through ${first.root}/rust/link/../target)`),
          ),
        ).toBe(prepare === makeLink);
        const tasks = allTasks(graphs[0]);
        const [one, two] = [
          await first.hashTasks(tasks, { env }),
          await second.hashTasks(tasks, { env }),
        ];

        for (const task of tasks) {
          expect({ task, hash: one[task].value }).toEqual({ task, hash: two[task].value });
        }
      } finally {
        first.remove();
        second.remove();
        if (outside) {
          rmSync(outside, { recursive: true, force: true });
        }
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});

describe("a task's output", () => {
  it(
    "shows the warning about Cargo's directory that Nx does not ignore when the graph has it, whether the task runs or is restored, without the daemon",
    async () => {
      const workspace = FixtureWorkspace.create("patched-workspaces", withoutModelPatch);
      const gitignore = join(workspace.root, ".gitignore");
      try {
        const steps = await stepsOfCause(workspace, {}, unignoredWarning, {
          add: () => writeFileSync(gitignore, ""),
          remove: () => writeFileSync(gitignore, "target/\n"),
        });

        expect(steps).toEqual(followsTheCause);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );
});

// The warning about Cargo configuration that Nx does not hash
// (RISK-HOST-ENVIRONMENT): every task of the projects of
// the workspace concerned prints it, and no key holds it, so that a
// machine's Cargo home gives no keys of its own.
describe("the warning about Cargo configuration that Nx does not hash", () => {
  /** The output of `task` alone, after its header and below what graph creation printed. */
  const ownOutput = taskOutput;
  const guide = '(see "Cargo configuration that Nx does not hash" in the nx-rust caching guide)';
  const remedy = `run \`nx reset\` after each change to it; --skip-nx-cache covers only the command it is given to ${guide}.`;
  const ignoredWarning =
    "nx-rust: rust/.cargo/config.toml sets [env] for the Cargo workspace in rust, but an ignore rule leaves it out of the files that Nx reads, so Nx does not hash it, and a result cached before a change to it can be restored afterwards.";
  /** patched-workspaces where plain's library reads FLAVOUR, which an ignored file's [env] sets. */
  const ignoredEnv: FileChanges = {
    ".gitignore": "target/\nrust/.cargo/\n",
    "rust/.cargo/config.toml": '[env]\nFLAVOUR = "a"\n',
    "rust/crates/plain/src/lib.rs": 'pub const FLAVOUR: &str = env!("FLAVOUR");\n',
  };

  // @mara verifies REQ-INPUT-FILES
  it(
    "is printed by every task of the workspace where a .cargo/config.toml that .gitignore leaves out sets [env], while a build cached before a change to it is restored until nx reset",
    async () => {
      // plain's library reads FLAVOUR, which the ignored file's [env] sets.
      const workspace = FixtureWorkspace.create("patched-workspaces", ignoredEnv);
      const config = join(workspace.root, "rust", ".cargo", "config.toml");
      const texts = [ignoredWarning, `Stop ignoring it to have Nx hash it, or ${remedy}`];
      // Runs plain:build and says whether it ran cargo and what printed the warning.
      const build = async (args: string[] = []) => {
        const calls = taskCalls(workspace).length;
        const { status, output } = await runNx(workspace, ["run", "plain:build", ...args]);
        expectStatus({ status, output }, 0);
        return {
          ran: taskCalls(workspace).length > calls,
          lockfile: texts.every((text) => ownOutput(output, "rust:lockfile").includes(text)),
          build: texts.every((text) => ownOutput(output, "plain:build").includes(text)),
        };
      };
      try {
        const first = await build();
        writeFileSync(config, '[env]\nFLAVOUR = "b"\n');
        const changed = await build();
        const skipped = await build(["--skip-nx-cache"]);
        const afterSkipped = await build();
        const reset = await runNx(workspace, ["reset"]);
        const afterReset = await build();

        expect(first).toEqual({ ran: true, lockfile: true, build: true });
        // The accepted risk that the warning names: the key ignores the file,
        // and Nx stores nothing of a run with --skip-nx-cache.
        expect(changed).toEqual({ ran: false, lockfile: true, build: true });
        expect(skipped).toEqual({ ran: true, lockfile: true, build: true });
        expect(afterSkipped).toEqual({ ran: false, lockfile: true, build: true });
        expectStatus(reset, 0);
        expect(afterReset).toEqual({ ran: true, lockfile: true, build: true });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});

// The warnings that createDependencies finds, once Nx has merged the
// projects: createMetadata gives them to the
// targets they concern, and the key follows their cause.
describe("a task's output of the warnings about targetDefaults", () => {
  /** An entry keyed fmt-check that adds the fmt-check tasks of the crates' dependencies. */
  const addsDependencies = { "fmt-check": { dependsOn: ["...", "^fmt-check"] } };

  /** nx.json with `targetDefaults`, or without any for `undefined`. */
  const nxJsonWith =
    (targetDefaults: object | undefined, extra: object = {}) =>
    (current: string | undefined) => {
      const { targetDefaults: _dropped, ...config } = JSON.parse(current ?? "{}");
      return JSON.stringify({
        ...config,
        ...extra,
        ...(targetDefaults === undefined ? {} : { targetDefaults }),
      });
    };

  it.each<[string, object, "must differ" | "must not differ"]>([
    ["one that adds other projects' tasks", addsDependencies, "must differ"],
  ])(
    "follow an entry from a file that nx.json extends, which Nx does not hash, through the projects' configuration: %s",
    async (_case, targetDefaults, verdict) => {
      const outcomes = await compareCacheKeys({
        change: "an entry in base.json, which nx.json extends",
        fixture: "patched-workspaces",
        base: {
          files: {
            ...withoutModelPatch,
            "nx.json": nxJsonWith(undefined, { extends: "./base.json" }),
          },
        },
        before: { files: { "base.json": "{}\n" } },
        after: { files: { "base.json": JSON.stringify({ targetDefaults }) } },
        keys: { "api:fmt-check": verdict, "plain:fmt-check": verdict },
      });

      for (const { task, holds, before, after } of outcomes) {
        const changed = changedInputs(before, after);
        expect({ task, holds }).toEqual({ task, holds: true });
        expect({
          task,
          other: changed.filter((input) => !input.endsWith(":ProjectConfiguration")),
        }).toEqual({
          task,
          other: [],
        });
      }
    },
    HARNESS_TIMEOUT,
  );

  /** A plugin, listed after nx-rust, that gives api the tag `extra`. */
  const tagger = `exports.name = "tagger";
exports.createNodes = [
  "**/Cargo.toml",
  async (files) =>
    files
      .filter((file) => file === "rust/crates/api/Cargo.toml")
      .map((file) => [file, { projects: { "rust/crates/api": { tags: ["extra"] } } }]),
];
`;

  /** An entry filtered to the tag `extra` that adds the fmt-check tasks of the dependencies. */
  const taggedEntry = {
    "fmt-check": [{ filter: { projects: ["tag:extra"] }, dependsOn: ["...", "^fmt-check"] }],
  };

  /**
   * patched-workspaces with `tagger` and an `nx.json` that extends
   * `base.json`, which holds `targetDefaults`, where Nx hashes no change.
   */
  const extendedWithTagger = (plugins: boolean): FileChanges => ({
    ...withoutModelPatch,
    ...(plugins ? { "tagger.cjs": tagger } : {}),
    "base.json": "{}\n",
    "nx.json": (current) => {
      const config = JSON.parse(nxJsonWith(undefined, { extends: "./base.json" })(current));
      return JSON.stringify({
        ...config,
        plugins: [...config.plugins, ...(plugins ? ["./tagger.cjs"] : [])],
      });
    },
  });

  it.each<[string, boolean]>([["where another plugin gives the tag to api", true]])(
    "count an entry from a file that nx.json extends, filtered to a tag, for every crate with a target of its key, %s",
    async (_case, plugins) => {
      const outcomes = await compareCacheKeys({
        change: "an entry filtered to tag:extra in base.json",
        fixture: "patched-workspaces",
        base: { files: extendedWithTagger(plugins) },
        after: { files: { "base.json": JSON.stringify({ targetDefaults: taggedEntry }) } },
        // The input reaches every task of a crate with fmt-check, and no
        // task of the workspace project, which has none.
        keys: {
          "api:fmt-check": "must differ",
          "api:check": "must differ",
          "plain:fmt-check": "must differ",
          "rust:lockfile": "must not differ",
        },
      });

      for (const { task, holds, before, after } of outcomes) {
        const changed = changedInputs(before, after);
        expect({ task, holds }).toEqual({ task, holds: true });
        expect({
          task,
          other: changed.filter((input) => !input.endsWith(":ProjectConfiguration")),
        }).toEqual({ task, other: [] });
      }
    },
    HARNESS_TIMEOUT,
  );
});
