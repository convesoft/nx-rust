import type { ProjectConfiguration } from "@nx/devkit";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { targetDefaultsGuide } from "../src/graph/target-defaults";
import {
  changedFiles,
  type Env,
  expectStatus,
  FileChanges,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  pluginEntry,
  pluginWorkers,
  repositoryFiles,
  taskCalls,
  withoutColours,
} from "./harness";

// Checks target defaults
// with Nx's own graph creation and a real `nx g`. Every cached crate target
// but fmt-check depends on the workspace's lockfile task, so an entry that
// adds to a crate target's dependsOn keeps that dependency with "...", or it
// replaces it.

const pluginName = "@convesoft/nx-rust";
const nxVersion: string = require("nx/package.json").version;
const cargoExecutor = "@convesoft/nx-rust:cargo";
const cargoOutputsExecutor = "@convesoft/nx-rust:cargo-outputs";
const runExecutor = "@convesoft/nx-rust:run";
const lockfileExecutor = "@convesoft/nx-rust:lockfile";
const releasePublishExecutor = "@convesoft/nx-rust:release-publish";
/** The dependency of the crates' cached targets on the lockfile task of `rust`. */
const lockfileTask = { projects: ["directory:rust"], target: "lockfile" };

/** The crates of `subfolder-workspace`, each with its manifest, by name. */
const crates = {
  api: "rust/crates/api/Cargo.toml",
  codegen: "rust/crates/codegen/Cargo.toml",
  model: "rust/crates/model/Cargo.toml",
  testkit: "rust/crates/testkit/Cargo.toml",
};

/** Every crate of `subfolder-workspace`, as the report names a project. */
const allCrates = Object.entries(crates).map(([name, manifest]) => `${name} (${manifest})`);

/**
 * What `output` leaves out of a finding: `change`, what an entry does to
 * which targets, and each of `projects`, each a fact of its own. The reason
 * the report gives for the change, its layout and the order of the projects
 * are left out; the test checks for the fact and for what
 * the user can do.
 */
function missingFromReport(output: string, change: string, projects: string[]): string[] {
  return [change, ...projects].filter((fact) => !output.includes(fact));
}

/** A JS project beside the crates, whose `build` and `lint` a target default can reach. */
const web: FileChanges = {
  "web/project.json": JSON.stringify({
    name: "web",
    targets: { build: { executor: "nx:noop" }, lint: { executor: "nx:noop" } },
  }),
};

/**
 * The two ways in which Nx runs the plugin, as `env` of a command: in Nx's
 * own process, the harness's default, and in a plugin worker, Nx's default.
 *
 * Every case runs in Nx's own process, but the one where Cargo's
 * configuration picks a triple, which runs in a worker alone. A worker puts
 * process boundaries between the plugin and Nx, and only the cases that
 * cross one of them run in a worker: the guard's error and its warnings, which leave the
 * worker; `nx.json` and the projects that the plugins listed before and
 * after nx-rust give, which reach it; and what `createNodes` recorded, which
 * `createDependencies` reads in the same worker.
 * The permutations of rules and messages run in Nx's own process alone, in
 * {@link nxProcessOnly}.
 */
const pluginModes: [string, Env][] = [
  ["with the plugin in Nx's own process", {}],
  ["with the plugin in a worker", pluginWorkers],
];

/** Nx's own process alone, for a case that crosses no boundary that a case in both modes does not. */
const nxProcessOnly: [string, Env][] = [pluginModes[0]];

/** Sets `targetDefaults` in a fixture copy's `nx.json`. */
function targetDefaults(defaults: object): FileChanges {
  return {
    "nx.json": (nxJson) =>
      JSON.stringify({ ...JSON.parse(nxJson ?? "{}"), targetDefaults: defaults }),
  };
}

/**
 * Runs `nx show projects --json` in a copy of `subfolder-workspace` with
 * `files` and the Nx daemon off, and returns what Nx printed besides the
 * list, and the projects where it succeeded.
 */
async function showProjects(
  ...files: FileChanges[]
): Promise<{ status: number | null; output: string; workspace: FixtureWorkspace }> {
  return showProjectsWith({}, ...files);
}

/** {@link showProjects} with the variables `env`. */
async function showProjectsWith(
  env: Env,
  ...files: FileChanges[]
): Promise<{ status: number | null; output: string; workspace: FixtureWorkspace }> {
  const workspace = FixtureWorkspace.create("subfolder-workspace", web, ...files);
  const { status, output } = await workspace.nx(["show", "projects"], env);
  return { status, output: withoutColours(output), workspace };
}

/** Graph creation with `defaults` succeeds; returns its output and the merged projects. */
async function created(
  defaults: object,
  files: FileChanges = {},
): Promise<{ output: string; projects: Record<string, ProjectConfiguration> }> {
  return createdWith({}, targetDefaults(defaults), files);
}

/**
 * Creates the graph of a copy of `subfolder-workspace` with `files` and the
 * variables `env`, once, and returns what graph creation printed and the
 * merged projects; graph creation that fails fails the test with its error.
 */
async function createdWith(
  env: Env,
  ...files: FileChanges[]
): Promise<{ output: string; projects: Record<string, ProjectConfiguration> }> {
  const workspace = FixtureWorkspace.create("subfolder-workspace", web, ...files);
  try {
    const { graph, output } = await workspace.graphWithOutput(env);
    return { output: withoutColours(output), projects: graph.projects };
  } finally {
    workspace.remove();
  }
}

/** Graph creation with `defaults` and the variables `env` fails; returns Nx's error text. */
async function failed(defaults: object, files: FileChanges = {}, env: Env = {}): Promise<string> {
  const workspace = FixtureWorkspace.create(
    "subfolder-workspace",
    web,
    targetDefaults(defaults),
    files,
  );
  let caught: unknown;
  try {
    await workspace.graphWithOutput(env);
  } catch (error) {
    caught = error;
  } finally {
    workspace.remove();
  }
  expect(caught).toBeInstanceOf(GraphCreationError);
  const graphError = caught as GraphCreationError;
  const output = withoutColours(`${graphError.output}\n${graphError.message}`);
  expect(output).toContain("threw an error while creating dependencies");
  return output;
}

describe("a target default that adds dependencies on other projects' tasks", () => {
  it.each([["the ^ form", "^build", '"^build"']])(
    "in %s creates the graph and warns, naming the entry, the target, each crate and the fixes",
    async (_form, dependency, shown) => {
      const { output, projects } = await created({ build: { dependsOn: ["...", dependency] } });

      expect(projects.api.targets?.build.dependsOn).toEqual([lockfileTask, dependency]);
      expect(output).toContain(
        'The targetDefaults entry "build" in nx.json changes targets that nx-rust infers:',
      );
      expect(
        missingFromReport(output, `It adds ${shown} to the dependsOn of "build"`, allCrates),
      ).toEqual([]);
      expect(output).toContain(`To narrow the entry (${targetDefaultsGuide}), do one of these:`);
      expect(output).toContain(
        `Give the entry a "filter" that leaves these projects out, which needs the entry written as a list: "build": [{ "filter": { "projects": ["!tag:lang:rust"] }, ... }] where the crates carry the tag lang:rust, or a filter on the "executor" of the targets the entry is meant for.`,
      );
      expect(output).toContain(
        `Add an empty entry keyed by the executor of these targets, "${cargoOutputsExecutor}": {}.`,
      );
      expect(output).not.toContain('"..."');
    },
    HARNESS_TIMEOUT,
  );
});

describe("a target default that fails graph creation", () => {
  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "turns on caching for fmt, which stays uncached for good",
    async () => {
      const output = await failed({ fmt: { cache: true } });

      expect(
        missingFromReport(
          output,
          'It turns on caching for "fmt", which nx-rust leaves uncached',
          allCrates,
        ),
      ).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "turns on caching keyed by the plugin's executor for exactly the targets that the plugin leaves uncached, and says to remove the field",
    async () => {
      const output = await failed({ [cargoExecutor]: { cache: true } });

      expect(output).toContain(`The targetDefaults entry "${cargoExecutor}" in nx.json changes`);
      expect(
        missingFromReport(
          output,
          'It turns on caching for "fmt", which nx-rust leaves uncached',
          allCrates,
        ),
      ).toEqual([]);
      expect(
        missingFromReport(
          output,
          'It turns on caching for "audit" and "update", which nx-rust leaves uncached',
          ["rust (rust/Cargo.toml)"],
        ),
      ).toEqual([]);
      for (const cached of ["build", "check", "fmt-check", "lint", "test", "doc"]) {
        expect(output).not.toContain(`"${cached}"`);
      }
      expect(output).toContain('Remove "cache" from the entry.');
      expect(output).not.toContain(`"${cargoExecutor}": {}`);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it.each([["^build", "^build", '"^build"']])(
    "replaces the dependsOn of the crates' targets with %s, losing the dependency on the lockfile task, and also warns about the added dependency",
    async (_form, dependency, shown) => {
      const output = await failed({ build: { dependsOn: [dependency] } });

      expect(output).toContain(
        'The targetDefaults entry "build" in nx.json changes targets that nx-rust infers:',
      );
      expect(
        missingFromReport(
          output,
          'It replaces the dependsOn that nx-rust declares for "build"',
          allCrates,
        ),
      ).toEqual([]);
      expect(output).toContain(`To narrow the entry (${targetDefaultsGuide}), do one of these:`);
      expect(output).toContain(`putting "..." into the entry's "dependsOn" list`);
      expect(
        missingFromReport(output, `It adds ${shown} to the dependsOn of "build"`, allCrates),
      ).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    'replaces the inputs of test, and says to keep them with "..."',
    async () => {
      const output = await failed({ test: { inputs: ["default", "^default"] } });

      expect(
        missingFromReport(
          output,
          'It replaces the inputs that nx-rust declares for "test"',
          allCrates,
        ),
      ).toEqual([]);
      expect(output).toContain(`putting "..." into the entry's "inputs" list`);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    'replaces the outputs of build on the crates with executables, and says to keep them with "..."; an entry that keeps them is not reported',
    async () => {
      // The crates of subfolder-workspace are libraries, whose build declares no outputs.
      const replaced = FixtureWorkspace.create(
        "crate-shapes",
        targetDefaults({ build: { outputs: ["{projectRoot}/dist"] } }),
      );
      try {
        const { status, output } = await replaced.nx(["show", "projects"]);

        expectStatus({ status, output }, "nonzero");
        expect(
          missingFromReport(
            withoutColours(output),
            'It replaces the outputs that nx-rust declares for "build"',
            ["cli (rust/crates/cli/Cargo.toml)", "server (rust/crates/server/Cargo.toml)"],
          ),
        ).toEqual([]);
        expect(withoutColours(output)).toContain(`putting "..." into the entry's "outputs" list`);
      } finally {
        replaced.remove();
      }

      const kept = FixtureWorkspace.create(
        "crate-shapes",
        targetDefaults({ build: { outputs: ["...", "{projectRoot}/dist"] } }),
      );
      try {
        const { graph, output } = await kept.graphWithOutput();

        expect(withoutColours(output)).not.toContain("targetDefaults");
        const outputs = graph.projects.cli.targets?.build.outputs;
        expect(outputs).toContain("{projectRoot}/dist");
        expect(outputs?.length).toBeGreaterThan(1);
      } finally {
        kept.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "names the elements of a list that apply, and a glob key",
    async () => {
      const output = await failed({
        update: [{ filter: { projects: ["web"] }, cache: true }, { cache: true }],
        "fmt*": { cache: true },
      });

      expect(output).toContain(
        'The targetDefaults entry "update" in nx.json (its element 1) changes targets that nx-rust infers:',
      );
      expect(output).toContain(
        'The targetDefaults entry "fmt*" in nx.json changes targets that nx-rust infers:',
      );
      // fmt-check, which the key matches too, is cached by the plugin.
      expect(output).toContain('It turns on caching for "fmt", which');
    },
    HARNESS_TIMEOUT,
  );
});

describe("nothing is reported", () => {
  it(
    'for "...", an entry no Rust target matches, a filter that leaves the crates out, or another executor',
    async () => {
      const { output, projects } = await created({
        update: { inputs: ["...", "{workspaceRoot}/.tool-versions"] },
        e2e: { cache: true, dependsOn: ["^build"] },
        build: [{ filter: { projects: ["web"] }, cache: true, dependsOn: ["^build"] }],
        lint: [{ filter: { executor: "nx:noop" }, cache: true }],
        fmt: [{ filter: { plugin: "@nx/js" }, cache: true }],
        test: { executor: "@nx/jest:jest", inputs: ["default"] },
      });

      expect(output).not.toContain("targetDefaults");
      // Nx drops an entry with another executor for the crates' targets.
      expect(projects.api.targets?.test.inputs).toContain("^default");
      expect(projects.api.targets?.fmt.cache).toBe(false);
      // The entries do apply where they are meant to.
      expect(projects.web.targets?.build).toMatchObject({ cache: true, dependsOn: ["^build"] });
      expect(projects.web.targets?.lint.cache).toBe(true);
      expect(projects.api.targets?.build.dependsOn).toEqual([lockfileTask]);
      const workspaceProject = Object.values(projects).find((project) => project.root === "rust");
      expect(workspaceProject?.targets?.update.inputs).toEqual([
        "{projectRoot}/Cargo.lock",
        "{projectRoot}/Cargo.toml",
        { externalDependencies: [] },
        "{workspaceRoot}/.tool-versions",
      ]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "for a repository without targetDefaults, which gets no warning either",
    async () => {
      const { output, projects } = await createdWith({});

      expect(output).not.toContain("nx-rust");
      expect(output).not.toContain("targetDefaults");
      expect(projects.api.targets?.build.cache).toBe(true);
      expect(projects.api.targets?.fmt.cache).toBe(false);
    },
    HARNESS_TIMEOUT,
  );
});

describe("a target default that writes out the dependency on the lockfile task", () => {
  // Nx rewrites the project names in the dependsOn of the project nodes that
  // a plugin in its own process returns and writes them back only where the
  // list survives the merge, so a list that an entry replaces kept Nx's
  // placeholder in what the plugin had inferred.
  // A plugin in a worker hands Nx a copy, so only Nx's own process can show
  // that.
  const modes = nxProcessOnly;

  it.each(modes)(
    "creates the graph without a finding where the entry is exactly what the plugin declares, %s",
    async (_mode, env) => {
      const { output, projects } = await createdWith(
        env,
        targetDefaults({ test: { dependsOn: [lockfileTask] } }),
      );

      expect(output).not.toContain("targetDefaults");
      expect(projects.api.targets?.test.dependsOn).toEqual([lockfileTask]);
    },
    HARNESS_TIMEOUT,
  );

  // With the plugin in Nx's own process, where the comparison used to read
  // Nx's placeholder. Each entry differs from the declared one in a field
  // that Nx's task graph reads, or names the same task in a form that holds
  // only in this workspace.
  it.each<[string, unknown[]]>([
    ["names another target", [{ projects: ["directory:rust"], target: "update" }]],
    ["leaves the dependency out", []],
  ])(
    "is reported as replacing the dependsOn where the entry %s",
    async (_case, dependsOn) => {
      const output = await failed({ test: { dependsOn } });

      expect(
        missingFromReport(
          output,
          'It replaces the dependsOn that nx-rust declares for "test"',
          allCrates,
        ),
      ).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );
});

describe("a declared reference to a project that a file renames", () => {
  // Nx gives each project name in a dependsOn or inputs that the plugin
  // declares the final name of the project that had it when the plugin's
  // projects were merged: here model's
  // project.json renames it model-rs. The check gives the declared
  // references the same names, and a difference that it still cannot
  // attribute does not switch off the check of another field.

  const modelRenamed: FileChanges = {
    "rust/crates/model/project.json": JSON.stringify({ name: "model-rs" }),
  };

  /** A table of api's `check` in its manifest, such as `dependsOn = [...]`. */
  function apiCheck(table: string): FileChanges {
    return {
      "rust/crates/api/Cargo.toml": (manifest) =>
        `${manifest}\n[package.metadata.nx.targets.check]\n${table}\n`,
    };
  }

  /** The heading of the paragraph about the first element of the entry keyed `check`. */
  const checkElement = 'The targetDefaults entry "check" in nx.json (its element 0) changes';

  /** The start of the warning that the check cannot tell who changed api's `check`. */
  const unattributedCheck =
    'The target "check" of the Rust project api (rust/crates/api/Cargo.toml) differs from what nx-rust infers in';

  /** Each form of api's dependency on model's `check` that Nx renames. */
  const references: [string, string][] = [
    ["a list of projects", 'dependsOn = ["...", { projects = ["model"], target = "check" }]'],
    ["a project:target string", 'dependsOn = ["...", "model:check"]'],
    ["a projects string", 'dependsOn = ["...", { projects = "model", target = "check" }]'],
  ];

  /** Each case in Nx's own process alone, with the mode first and its variables last. */
  const inNxProcess = <T extends unknown[]>(cases: T[]): [string, ...T, Env][] =>
    nxProcessOnly.flatMap(([mode, env]) =>
      cases.map((item): [string, ...T, Env] => [mode, ...item, env]),
    );

  it.each(inNxProcess(references))(
    "%s: an entry filtered to api that replaces the inputs of check is an error that names it, where the dependency is %s",
    async (_mode, _form, table, env) => {
      const output = await failed(
        { check: [{ filter: { projects: ["api"] }, inputs: ["default"] }] },
        { ...apiCheck(table), ...modelRenamed },
        env,
      );

      expect(output).toContain(checkElement);
      expect(
        missingFromReport(output, 'It replaces the inputs that nx-rust declares for "check"', [
          `api (${crates.api})`,
        ]),
      ).toEqual([]);
      expect(output).not.toContain(unattributedCheck);
    },
    HARNESS_TIMEOUT,
  );

  // A JS project that its package.json names web and its project.json
  // renames web-app, both after the plugin's projects were merged: whether
  // Nx gives a reference to web the name web-app depends on the names that
  // projects of other plugins had at the time, which the check cannot see.
});

describe("the layer that made a change", () => {
  it(
    "is the target default when a project.json supplies the target's executor, which takes the target away from an entry filtered to the plugin",
    async () => {
      const output = await failed(
        {
          [cargoExecutor]: [{ filter: { plugin: pluginEntry() }, options: {} }],
          fmt: { cache: true },
        },
        {
          "rust/crates/api/project.json": JSON.stringify({
            targets: { fmt: { executor: cargoExecutor } },
          }),
        },
      );

      expect(output).toContain(
        'The targetDefaults entry "fmt" in nx.json changes targets that nx-rust infers:',
      );
      expect(
        missingFromReport(output, 'It turns on caching for "fmt", which nx-rust leaves uncached', [
          "api (rust/crates/api/Cargo.toml)",
        ]),
      ).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  // The entry keeps exactly the inputs that the plugin declares for update.
});

describe("a dependency's projects", () => {
  it(
    "resolve as Nx resolves them: a pattern that matches another project is reported",
    async () => {
      const { output } = await created({
        build: [
          {
            filter: { projects: ["api"] },
            dependsOn: ["...", { projects: ["mod*"], target: "lint" }],
          },
        ],
      });

      expect(
        missingFromReport(
          output,
          'It adds {"projects":["mod*"],"target":"lint"} to the dependsOn of "build"',
          ["api (rust/crates/api/Cargo.toml)"],
        ),
      ).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );
});

describe("combinations", () => {
  it(
    "an entry keyed by the executor and one keyed by the name: Nx takes the executor's, and only it is reported",
    async () => {
      const output = await failed({
        [cargoExecutor]: { cache: true },
        lint: { dependsOn: ["^lint"] },
      });

      expect(output).toContain(`The targetDefaults entry "${cargoExecutor}" in nx.json changes`);
      expect(output).not.toContain('The targetDefaults entry "lint"');
    },
    HARNESS_TIMEOUT,
  );

  it(
    "a target renamed through targetNames: the entry for its new name is reported, the one for its old name is not",
    async () => {
      const { status, output, workspace } = await showProjects({
        "nx.json": (nxJson) => {
          const config = JSON.parse(nxJson ?? "{}");
          return JSON.stringify({
            ...config,
            plugins: config.plugins.map((entry: string | { plugin: string }) => ({
              plugin: typeof entry === "string" ? entry : entry.plugin,
              options: { targetNames: { lint: "clippy" } },
            })),
            targetDefaults: { clippy: { inputs: ["default"] }, lint: { dependsOn: ["^lint"] } },
          });
        },
      });
      workspace.remove();

      expectStatus({ status, output }, "nonzero");
      expect(
        missingFromReport(
          output,
          'It replaces the inputs that nx-rust declares for "clippy"',
          allCrates,
        ),
      ).toEqual([]);
      expect(output).not.toContain('The targetDefaults entry "lint"');
    },
    HARNESS_TIMEOUT,
  );

  describe('a targets table in Cargo metadata that keeps the inputs with "..."', () => {
    // The workspace project's update, with one input more than inferred.
    const table: FileChanges = {
      "rust/Cargo.toml": (manifest) =>
        `${manifest}\n[workspace.metadata.nx.project.targets.update]\ninputs = ["...", "{projectRoot}/extra.toml"]\n`,
    };

    it(
      "is part of what the plugin declares: an entry that replaces it is reported",
      async () => {
        const output = await failed({ update: { inputs: ["default"] } }, table);

        expect(
          missingFromReport(output, 'It replaces the inputs that nx-rust declares for "update"', [
            "rust (rust/Cargo.toml)",
          ]),
        ).toEqual([]);
      },
      HARNESS_TIMEOUT,
    );
  });
});

/** Where {@link otherPlugin} differs from its default shape. */
interface OtherPluginShape {
  /** The target that it gives api with the cargo executor; `fmt` by default. */
  target?: string;
  /** Whether nx.json lists it before nx-rust; after it by default. */
  before?: boolean;
  /** Whether it gives api the tag `extra`; it does by default. */
  tagged?: boolean;
  /** The target's configuration; the cargo executor, with `cache: true` if `cache`, by default. */
  configuration?: object;
}

/**
 * Another inference plugin, named `other` and registered after nx-rust, that
 * adds the tag `extra` to api and contributes an `fmt` target with the
 * cargo executor, with `cache: true` if `cache`, as the review of pull
 * request #32 set it up on `build` while the plugin left that uncached.
 */
function otherPlugin(
  cache: boolean,
  defaults: object | undefined,
  shape: OtherPluginShape = {},
): FileChanges {
  const {
    target = "fmt",
    before = false,
    tagged = true,
    configuration = { executor: cargoExecutor, ...(cache ? { cache: true } : {}) },
  } = shape;
  const project = {
    name: "api",
    ...(tagged ? { tags: ["extra"] } : {}),
    targets: { [target]: configuration },
  };
  return {
    "other.cjs": `exports.name = "other";
exports.createNodes = [
  "**/Cargo.toml",
  async (files) =>
    files
      .filter((file) => file === "rust/crates/api/Cargo.toml")
      .map((file) => [file, { projects: { "rust/crates/api": ${JSON.stringify(project)} } }]),
];
`,
    "nx.json": (nxJson) => {
      const config = JSON.parse(nxJson ?? "{}");
      return JSON.stringify({
        ...config,
        plugins: before ? ["./other.cjs", ...config.plugins] : [...config.plugins, "./other.cjs"],
        ...(defaults === undefined ? {} : { targetDefaults: defaults }),
      });
    },
  };
}

/** The warning for a change of api's fmt that the plugin cannot attribute. */
const unattributedFmt = [
  'The target "fmt" of the Rust project api (rust/crates/api/Cargo.toml) differs from what nx-rust infers in "cache", and nx-rust cannot tell which configuration changed it: it sees the targetDefaults of nx.json and the project\'s own project.json and package.json, but not, for example, another plugin listed in nx.json.',
  `Run \`nx show target api:fmt --json\` and look under "sourceMap" for the file and entry behind each of these fields. If it is a targetDefaults entry, narrow it as ${targetDefaultsGuide} shows.`,
].join("\n");

describe("a change that the plugin cannot attribute", () => {
  it(
    "where another plugin adds a tag that an entry's filter selects: an error that names the entry, which the tag lets apply",
    async () => {
      const output = await failed(
        {},
        otherPlugin(false, { fmt: [{ filter: { projects: ["tag:extra"] }, cache: true }] }),
      );

      expect(output).toContain('The targetDefaults entry "fmt" in nx.json (its element 0) changes');
      expect(
        missingFromReport(output, 'It turns on caching for "fmt", which nx-rust leaves uncached', [
          `api (${crates.api})`,
        ]),
      ).toEqual([]);
      expect(output).not.toContain(unattributedFmt);
    },
    HARNESS_TIMEOUT,
  );

  it.each(nxProcessOnly)(
    "%s: is the same warning where another plugin turns on caching and targetDefaults is absent, since the executor refuses the task either way",
    async (_mode, env) => {
      const { output, projects } = await createdWith(env, otherPlugin(true, undefined));

      expect(output).toContain(unattributedFmt);
      expect(projects.api.targets?.fmt.cache).toBe(true);
    },
    HARNESS_TIMEOUT,
  );
});

// The maintainer's decision of 15 November 2026: a lost inputs, outputs or dependsOn entry that neither a
// targetDefaults entry nor the crate's own project.json or package.json
// explains fails graph creation; the crate's own files are its statement.
describe("another layer that takes away what the plugin declares", () => {
  /** A plugin, listed after nx-rust unless `before`, whose node gives api's check `configuration`. */
  const checkPlugin = (configuration: object, defaults?: object, before = false) =>
    otherPlugin(false, defaults, { target: "check", tagged: false, before, configuration });

  /** The inputs that such a plugin gives api's check in place of the plugin's. */
  const narrowed = { inputs: ["default"] };

  /** The entries that `nx add` writes into targetDefaults. */
  const addedEntries = {
    [cargoExecutor]: {},
    [runExecutor]: {},
    [lockfileExecutor]: {},
  };

  /** The error's line for api's check losing inputs, up to its first lost entry. */
  const lostInputs = `"check" of api (${crates.api}) lacks entries of its "inputs" that nx-rust declares: "^default"`;

  // In a worker as well without targetDefaults: the plugin listed after
  // nx-rust, whose node Nx merges over the plugin's, reaches the check in the
  // worker only through what Nx passes it.
  it.each<[string, string, object | undefined, Env]>([
    ...pluginModes.map(([mode, env]): [string, string, object | undefined, Env] => [
      mode,
      "no targetDefaults",
      undefined,
      env,
    ]),
    ...nxProcessOnly.map(([mode, env]): [string, string, object | undefined, Env] => [
      mode,
      "the entries that nx add writes",
      addedEntries,
      env,
    ]),
  ])(
    "%s: a plugin after nx-rust that replaces the inputs of check fails graph creation with %s, naming what was lost, the plugin and the fixes, so that no task runs",
    async (_mode, _case, defaults, env) => {
      const workspace = FixtureWorkspace.create(
        "subfolder-workspace",
        web,
        checkPlugin(narrowed, defaults),
      );
      try {
        const shown = await workspace.nx(["show", "projects"], env);
        const output = withoutColours(shown.output);

        expectStatus(shown, "nonzero");
        expect(output).toContain(
          "Another plugin takes away or narrows what nx-rust declares for targets that it infers, and neither a targetDefaults entry in nx.json nor the projects' own project.json or package.json does it:",
        );
        expect(output).toContain(lostInputs);
        expect(output).toContain(
          'nx.json lists these plugins after nx-rust, whose targets Nx merges over nx-rust\'s: "./other.cjs".',
        );
        expect(output).toContain('{ "plugin": "./other.cjs", "exclude": ["rust/crates/api/**"] }');
        expect(output).toContain('"inputs": ["...", <its entries>]');
        expect(output).toContain("such as rust/crates/api/project.json");
        expect(output).not.toContain("nx show projects` lists it");
        expect(output).not.toContain("cannot tell which configuration changed it");

        // What made the stale hit possible no longer runs at all.
        const run = await workspace.nx(["run", "api:check", "--output-style=static"], env);
        expectStatus(run, "nonzero");
        expect(withoutColours(run.output)).toContain(lostInputs);
        expect(taskCalls(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each<[string, object, string]>([
    [
      "whose dependsOn: [] loses the dependency on the lockfile task",
      { dependsOn: [] },
      `"check" of api (${crates.api}) lacks entries of its "dependsOn" that nx-rust declares: ${JSON.stringify(lockfileTask)}.`,
    ],
  ])(
    "a plugin after nx-rust %s fails graph creation in the same way",
    async (_case, configuration, line) => {
      const { status, output, workspace } = await showProjects(checkPlugin(configuration));
      workspace.remove();

      expectStatus({ status, output }, "nonzero");
      expect(output).toContain(line);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "a plugin after nx-rust whose outputs: [] loses the executable of a build fails graph creation in the same way",
    async () => {
      const workspace = FixtureWorkspace.create("binary-tests", {
        "other.cjs": `exports.name = "other";
exports.createNodes = [
  "**/Cargo.toml",
  async (files) =>
    files
      .filter((file) => file === "rust/crates/app/Cargo.toml")
      .map((file) => [file, { projects: { "rust/crates/app": { targets: { build: { outputs: [] } } } } }]),
];
`,
        "nx.json": (nxJson) => {
          const config = JSON.parse(nxJson ?? "{}");
          return JSON.stringify({ ...config, plugins: [...config.plugins, "./other.cjs"] });
        },
      });
      try {
        const { status, output } = await workspace.nx(["show", "projects"]);

        expectStatus({ status, output }, "nonzero");
        expect(withoutColours(output)).toContain(
          '"build" of app (rust/crates/app/Cargo.toml) lacks entries of its "outputs" that nx-rust declares: "{workspaceRoot}/rust/target/{options.targetTriple ?? .}/{options.profile ?? debug}/app',
        );
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each(
    nxProcessOnly.flatMap(([mode, env]): [string, string, FileChanges[], Env][] => [
      [
        mode,
        '"..." at the head of the plugin\'s list',
        [checkPlugin({ inputs: ["...", "default"] })],
        env,
      ],
    ]),
  )(
    "%s: the fix of %s creates the graph and prints nothing",
    async (_mode, _fix, files, env) => {
      const { status, output, workspace } = await showProjectsWith(env, ...files);
      workspace.remove();

      expectStatus({ status, output }, 0);
      expect(output).not.toContain("nx-rust");
    },
    HARNESS_TIMEOUT,
  );

  it.each(
    nxProcessOnly.flatMap(([mode, env]): [string, string, FileChanges, Env][] => [
      [
        mode,
        "a project.json",
        { "rust/crates/api/project.json": JSON.stringify({ targets: { check: narrowed } }) },
        env,
      ],
    ]),
  )(
    "%s: the same inputs from %s in api's folder are the crate's own statement: the graph is created and nothing is printed",
    async (_mode, _file, files, env) => {
      const { output, projects } = await createdWith(env, files);

      expect(output).not.toContain("nx-rust");
      expect(projects.api.targets?.check.inputs).toEqual(["default"]);
    },
    HARNESS_TIMEOUT,
  );
});

// The same decision applied to what a list means: a negated pattern or a named input defined anew takes
// files out of the key while every inferred entry stays.
describe("another layer that narrows what a list of the plugin means", () => {
  /** A plugin, listed after nx-rust, that contributes a node to one crate. */
  const cratePlugin = (crate: keyof typeof crates, node: object): FileChanges => ({
    "other.cjs": `exports.name = "other";
exports.createNodes = [
  "**/Cargo.toml",
  async (files) =>
    files
      .filter((file) => file === "${crates[crate]}")
      .map((file) => [file, { projects: { "rust/crates/${crate}": ${JSON.stringify(node)} } }]),
];
`,
    "nx.json": (nxJson) => {
      const config = JSON.parse(nxJson ?? "{}");
      return JSON.stringify({ ...config, plugins: [...config.plugins, "./other.cjs"] });
    },
  });

  describe.each(pluginModes)("inferred target coverage %s", (_mode, env) => {
    const excludeSources = "!{projectRoot}/src/**/*";
    const namedInputs = (inputs: object): FileChanges => ({
      "nx.json": (json) => JSON.stringify({ ...JSON.parse(json ?? "{}"), namedInputs: inputs }),
    });

    async function rejected(...files: FileChanges[]): Promise<string> {
      const { status, output, workspace } = await showProjectsWith(env, ...files);
      workspace.remove();
      expectStatus({ status, output }, "nonzero");
      return output;
    }

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it.each([excludeSources, "production"])(
      "rejects a check default that excludes sources through %s",
      async (input) => {
        const output = await rejected(
          targetDefaults({ check: { inputs: ["...", input] } }),
          namedInputs({ production: ["default", excludeSources] }),
        );
        expect(output).toContain('targetDefaults entry "check" in nx.json');
        expect(output).toContain(input);
        expect(output).toContain(`api (${crates.api})`);
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it.each(["!{workspaceRoot}/rust/target/debug/api", "!{workspaceRoot}/debug/!(other)"])(
      "rejects a build default that excludes api's executable with %s",
      async (binary) => {
        const output = await rejected(targetDefaults({ build: { outputs: ["...", binary] } }), {
          "rust/crates/api/src/main.rs": "fn main() {}\n",
        });
        expect(output).toContain('targetDefaults entry "build" in nx.json');
        expect(output).toContain(binary);
        expect(output).toContain(`api (${crates.api})`);
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it(
      "rejects an executor default that drops Cargo.lock from audit and update",
      async () => {
        const output = await rejected(
          targetDefaults({ [cargoExecutor]: { inputs: ["...", "production"] } }),
          namedInputs({ production: ["default"] }),
        );
        expect(output).toContain(`targetDefaults entry "${cargoExecutor}" in nx.json`);
        expect(output).toContain('"audit"');
        expect(output).toContain('"update"');
        expect(output).toContain("rust/Cargo.lock");
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it(
      "rejects a later plugin's self exclusion with dependencies: false",
      async () => {
        const output = await rejected(
          cratePlugin("api", {
            namedInputs: { narrow: [excludeSources] },
            targets: { check: { inputs: ["...", { input: "narrow", dependencies: false }] } },
          }),
        );
        expect(output).toContain(`"check" of api (${crates.api})`);
        expect(output).toContain("./other.cjs");
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it(
      "rejects a later plugin that narrows the ^default api reads from model",
      async () => {
        // Only consumers read model's default. Its own targets still cover the sources.
        const targets = ["build", "check", "lint", "test", "fmt-check", "fmt"];
        const output = await rejected(
          {
            "rust/crates/model/project.json": JSON.stringify({
              namedInputs: { selfFiles: ["{projectRoot}/**/*", "{workspaceRoot}/rust/Cargo.toml"] },
              targets: Object.fromEntries(
                targets.map((name) => [name, { inputs: ["selfFiles", "^default"] }]),
              ),
            }),
          },
          cratePlugin("model", { namedInputs: { default: ["{projectRoot}/Cargo.toml"] } }),
        );
        expect(output).toContain(`"check" of api (${crates.api})`);
        expect(output).toContain("rust/crates/model/src/lib.rs");
        expect(output).not.toContain(`of model (${crates.model})`);
        expect(output).toContain("./other.cjs");
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-TARGET-DEFAULT-GUARD
    it(
      "respects a dependency's own named input override",
      async () => {
        const { status, output, workspace } = await showProjectsWith(env, {
          "rust/crates/model/project.json": JSON.stringify({
            namedInputs: { default: ["{projectRoot}/Cargo.toml"] },
          }),
        });
        workspace.remove();
        expectStatus({ status, output }, 0);
        expect(output).not.toContain("nx-rust");
      },
      HARNESS_TIMEOUT,
    );

    it(
      "allows workspace and dependency exclusions Nx ignores and a default matching no files",
      async () => {
        const { status, output, workspace } = await showProjectsWith(
          env,
          targetDefaults({
            lint: { inputs: ["...", "!{projectRoot}/**/*.spec.ts"] },
            build: {
              outputs: [
                "...",
                "!{workspaceRoot}/unrelated/**",
                "!{workspaceRoot}/debug/!(api|api.wasm)",
              ],
            },
          }),
          { "rust/crates/api/src/main.rs": "fn main() {}\n" },
          cratePlugin("api", {
            targets: {
              check: { inputs: ["...", "!{workspaceRoot}/rust/crates/api/src/**/*"] },
              test: { inputs: ["...", { fileset: excludeSources, dependencies: true }] },
            },
          }),
        );
        workspace.remove();
        expectStatus({ status, output }, 0);
        expect(output).not.toContain("nx-rust");
      },
      HARNESS_TIMEOUT,
    );
  });

  /** A node that narrows api's check, with the line of the error about it. */
  const narrowings: [string, object, string][] = [
    [
      "a negated pattern added to check's inputs",
      { targets: { check: { inputs: ["...", "!{projectRoot}/src/**/*"] } } },
      `"check" of api (${crates.api}) has entries of its "inputs" that leave files out: "!{projectRoot}/src/**/*".`,
    ],
  ];

  it.each(
    nxProcessOnly.flatMap(([mode, env]) =>
      narrowings.map(([node, change, line]): [string, string, object, string, Env] => [
        mode,
        node,
        change,
        line,
        env,
      ]),
    ),
  )(
    "%s: %s by a plugin after nx-rust fails graph creation, so that no task runs",
    async (_mode, _node, change, line, env) => {
      const workspace = FixtureWorkspace.create(
        "subfolder-workspace",
        web,
        cratePlugin("api", change),
      );
      try {
        const shown = await workspace.nx(["show", "projects"], env);
        const output = withoutColours(shown.output);

        expectStatus(shown, "nonzero");
        expect(output).toContain(line);
        expect(output).toContain(
          "Another plugin takes away or narrows what nx-rust declares for targets that it infers",
        );
        expect(output).toContain('{ "plugin": "./other.cjs", "exclude": ["rust/crates/api/**"] }');
        expect(output).toContain(
          "give these projects no negated pattern or named input of its own",
        );

        // What made the stale hit possible no longer runs at all.
        const run = await workspace.nx(["run", "api:check", "--output-style=static"], env);
        expectStatus(run, "nonzero");
        expect(withoutColours(run.output)).toContain(line);
        expect(taskCalls(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each(
    nxProcessOnly.flatMap(([mode, env]) =>
      narrowings.flatMap(([node, change]): [string, string, string, FileChanges[], Env][] => [
        [
          mode,
          node,
          "in api's own project.json",
          [{ "rust/crates/api/project.json": JSON.stringify(change) }],
          env,
        ],
      ]),
    ),
  )(
    "%s: %s %s creates the graph and prints nothing",
    async (_mode, _node, _where, files, env) => {
      const { status, output, workspace } = await showProjectsWith(env, ...files);
      workspace.remove();

      expectStatus({ status, output }, 0);
      expect(output).not.toContain("nx-rust");
    },
    HARNESS_TIMEOUT,
  );

  it.each(
    nxProcessOnly.flatMap(([mode, env]): [string, string, object, Env][] => [
      [
        mode,
        "a file added to check's inputs",
        { targets: { check: { inputs: ["...", "{workspaceRoot}/extra.txt"] } } },
        env,
      ],
    ]),
  )(
    "%s: %s by a plugin after nx-rust only widens: the graph is created and nothing is printed",
    async (_mode, _change, node, env) => {
      const { status, output, workspace } = await showProjectsWith(env, cratePlugin("api", node));
      workspace.remove();

      expectStatus({ status, output }, 0);
      expect(output).not.toContain("nx-rust");
    },
    HARNESS_TIMEOUT,
  );
});

describe("init", () => {
  /**
   * Runs `init` in a copy of `subfolder-workspace` whose `nx.json` has only
   * `defaults`, with `files` applied.
   */
  async function init(
    defaults: object,
    files: FileChanges = {},
  ): Promise<{
    status: number | null;
    output: string;
    changed: string[];
    nxJson: Record<string, unknown>;
  }> {
    const workspace = FixtureWorkspace.create(
      "subfolder-workspace",
      { "nx.json": `${JSON.stringify({ targetDefaults: defaults }, null, 2)}\n` },
      files,
    );
    try {
      const before = repositoryFiles(workspace.root);
      const { status, output } = await workspace.nx(["g", `${pluginName}:init`]);
      const after = repositoryFiles(workspace.root);
      return {
        status,
        output: withoutColours(output),
        changed: changedFiles(before, after),
        nxJson: JSON.parse(after.get("nx.json") ?? "null"),
      };
    } finally {
      workspace.remove();
    }
  }

  /** The empty entries that init adds for the plugin's executors. */
  const added = {
    [cargoExecutor]: {},
    [cargoOutputsExecutor]: {},
    [runExecutor]: {},
    [lockfileExecutor]: {},
    [releasePublishExecutor]: {},
  };
  /** How init's line names them. */
  const addedNames = `"${cargoExecutor}": {}, "${cargoOutputsExecutor}": {}, "${runExecutor}": {}, "${lockfileExecutor}": {} and "${releasePublishExecutor}": {}`;

  /** Init's line about the entries it added. */
  const addedLine = (entries: string) =>
    `Added ${entries} to targetDefaults in nx.json, keyed by the executors of the targets that nx-rust infers.`;
  /** The part of that line that names no entry. */
  const addedAny = "to targetDefaults in nx.json, keyed by the executors";

  it.each<[string, object]>([["turns on caching for fmt", { fmt: { cache: true } }]])(
    "adds the empty entries for the plugin's executors and registers the plugin beside an entry keyed by a target name that %s",
    async (_case, defaults) => {
      const { status, output, changed, nxJson } = await init(defaults);

      expectStatus({ status, output }, 0);
      expect(changed).toEqual(["nx.json"]);
      // The name-keyed entries stay as they were, ahead of the added ones.
      expect(nxJson).toEqual({ targetDefaults: { ...defaults, ...added }, plugins: [pluginName] });
      expect(Object.keys(nxJson.targetDefaults as object)).toEqual([
        ...Object.keys(defaults),
        cargoExecutor,
        cargoOutputsExecutor,
        runExecutor,
        lockfileExecutor,
        releasePublishExecutor,
      ]);
      expect(output).toContain(addedLine(addedNames));
      expect(output).toContain(
        `Nx chooses an entry keyed by a target's executor before one keyed by the target's name or a glob, so entries such as "build" or "test" apply to your other projects and not to Rust targets, whose inputs, outputs, caching and dependencies nx-rust declares itself (${targetDefaultsGuide}).`,
      );
      // The check judged nx.json with the added entries, which keep the
      // name-keyed entries away from Rust targets.
      expect(output).not.toContain("changes targets that nx-rust infers");
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops with graph creation's message and leaves nx.json unchanged for an entry keyed by the plugin's executor that turns on caching",
    async () => {
      const { status, output, changed } = await init({
        [cargoExecutor]: { cache: true },
        build: { cache: true },
      });

      expectStatus({ status, output }, 1);
      expect(output).toContain(
        "nx-rust was not added to nx.json: Nx could not create the project graph with it.",
      );
      expect(output).toContain(
        `The targetDefaults entry "${cargoExecutor}" in nx.json changes targets that nx-rust infers:`,
      );
      expect(
        missingFromReport(
          output,
          'It turns on caching for "fmt", which nx-rust leaves uncached',
          allCrates,
        ),
      ).toEqual([]);
      expect(output).toContain(`To narrow the entry (${targetDefaultsGuide}), do one of these:`);
      // The entry keyed by the executor wins over the one keyed "build".
      expect(output).not.toContain('The targetDefaults entry "build"');
      expect(output).toContain("nx.json is unchanged.");
      expect(output).not.toContain(addedAny);
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "an empty entry keyed by @convesoft/nx-rust:cargo alone, as in a repository set up before build and doc got their own executor: an entry keyed build reaches the crates' build, and init adds the missing entry",
    async () => {
      const before = {
        build: { dependsOn: ["^build"] },
        [cargoExecutor]: {},
        [runExecutor]: {},
        [lockfileExecutor]: {},
      };
      const output = await failed(before);

      expect(output).toContain(
        'The targetDefaults entry "build" in nx.json changes targets that nx-rust infers:',
      );
      expect(output).toContain('It replaces the dependsOn that nx-rust declares for "build"');
      expect(output).toContain(
        `Add an empty entry keyed by the executor of these targets, "${cargoOutputsExecutor}": {}.`,
      );

      const result = await init(before);
      expectStatus(result, 0);
      expect(result.nxJson).toEqual({
        targetDefaults: { ...before, [cargoOutputsExecutor]: {}, [releasePublishExecutor]: {} },
        plugins: [pluginName],
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "stops with the message of another check and writes nothing, also beside an entry keyed by a target name",
    async () => {
      const { status, output, changed } = await init(
        { build: { cache: true } },
        { "rust/crates/api/Cargo.toml": "[package\n" },
      );

      expectStatus({ status, output }, 1);
      expect(output).toContain(
        "nx-rust was not added to nx.json: Nx could not create the project graph with it.",
      );
      expect(output).toContain(
        "`cargo metadata` failed for the Cargo workspace of rust/Cargo.toml",
      );
      expect(output).not.toContain("changes targets that nx-rust infers");
      expect(output).not.toContain(addedAny);
      expect(changed).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );
});

describe("an Nx without the parts that the check runs", () => {
  /** What the message says to do. */
  const remedy =
    "Use a supported Nx version, or a version of @convesoft/nx-rust that supports the installed one.";

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "needs Nx's hash inspector only when checking possible input losses",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      try {
        workspace.useNx(nxVersion);
        const inspector = realpathSync(
          join(workspace.root, "node_modules/nx/dist/src/hasher/hash-plan-inspector.js"),
        );
        // Break only the fixture's hard link.
        rmSync(inspector);
        writeFileSync(inspector, "module.exports = {};\n");
        expectStatus(await workspace.nx(["show", "projects"]), 0);
        const file = join(workspace.root, "nx.json");
        const config = JSON.parse(readFileSync(file, "utf8"));
        config.targetDefaults = { check: { inputs: ["...", "!{projectRoot}/src/**/*"] } };
        writeFileSync(file, JSON.stringify(config));
        const result = await workspace.nx(["show", "projects"]);
        expectStatus(result, "nonzero");
        expect(withoutColours(result.output)).toContain(
          "cannot check inferred Rust inputs with HashPlanInspector",
        );
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it("fails graph creation where an entry changes a Rust target, naming the installed Nx", async () => {
    const workspace = FixtureWorkspace.create(
      "subfolder-workspace",
      targetDefaults({ fmt: { cache: true } }),
    );
    try {
      // A copy of this repository's Nx whose devkit-internals lacks the export.
      workspace.useNx(nxVersion);
      const internalsFile = realpathSync(
        join(workspace.root, "node_modules", "nx", "dist", "src", "devkit-internals.js"),
      );
      const source = readFileSync(internalsFile, "utf8");
      const without = source.replace(
        /^Object\.defineProperty\(exports, "createTargetDefaultsResults".*\n/m,
        "",
      );
      expect(without).not.toBe(source);
      // A hard link to the real file: writing through it would change the real Nx.
      rmSync(internalsFile);
      writeFileSync(internalsFile, without);

      const { status, output } = await workspace.nx(["show", "projects"]);

      expectStatus({ status, output }, "nonzero");
      expect(withoutColours(output)).toContain(
        `nx-rust cannot check what the targetDefaults in nx.json do to Rust targets with the installed Nx ${nxVersion}: createTargetDefaultsResults from nx/src/devkit-internals is not a function.`,
      );
      expect(withoutColours(output)).toContain(remedy);
    } finally {
      workspace.remove();
    }
  });
});
