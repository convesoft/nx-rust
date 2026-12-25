import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type Env,
  expectStatus,
  FileChanges,
  FixtureGraph,
  FixtureName,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  withoutColours,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "./harness";

// Tests for the metadata tables and the
// plugin options, other than targetNames (targets.spec.ts), with a real
// cargo and Nx's own graph creation. Settings that take effect only in the
// cargo commands or the cache keys are checked where the plugin places them
// for the issues that build those effects.

const cargoExecutor = "@convesoft/nx-rust:cargo";
/** The option that carries the plugin's version where no npm node does. */
const pluginVersion = {
  pluginVersion: (require("../package.json") as { version: string }).version,
};

describe("per crate and per workspace", () => {
  // The virtual workspace in rust/ with the members api, codegen, model and
  // testkit; web is a JS project that crates can depend on.
  const files: FileChanges = {
    "web/project.json": JSON.stringify({ name: "web" }),
    "rust/Cargo.toml": (manifest) =>
      `${manifest}
[workspace.metadata.nx]
tags = ["lang:rust"]
implicitDependencies = ["web"]

[workspace.metadata.nx.targets.test.options]
features = ["workspace"]
noDefaultFeatures = true

[workspace.metadata.nx.targets.sqlx-prepare]
command = "cargo sqlx prepare"

[workspace.metadata.nx.project]
name = "rust-tools"
tags = ["scope:tooling"]

[workspace.metadata.nx.project.targets.doc.options]
noDeps = false

[workspace.metadata.nx.project.targets.coverage]
command = "cargo llvm-cov"
`,
    "rust/crates/api/Cargo.toml": (manifest) =>
      `${manifest}
[package.metadata.nx]
name = "backend-api"
tags = ["scope:backend", "lang:rust"]
implicitDependencies = ["codegen-js"]

[package.metadata.nx.targets.test.options]
features = ["integration"]

[package.metadata.nx.targets.migrate]
command = "cargo run -p api --bin migrate"
`,
    "codegen-js/project.json": JSON.stringify({ name: "codegen-js" }),
  };
  let graph: FixtureGraph;

  beforeAll(async () => {
    graph = await loadFixtureGraph("subfolder-workspace", { files });
  }, HARNESS_TIMEOUT);

  // @mara verifies REQ-METADATA-OVERRIDES
  it("lets a crate's option replace the workspace's and keeps the other options", () => {
    expect(graph.projects["backend-api"].targets.test.options).toEqual({
      features: ["integration"],
      noDefaultFeatures: true,
      ...pluginVersion,
    });
    expect(graph.projects.model.targets.test.options).toEqual({
      features: ["workspace"],
      noDefaultFeatures: true,
      ...pluginVersion,
    });
    expect(graph.projects.model.targets.test.executor).toBe(cargoExecutor);
  });

  // @mara verifies REQ-METADATA-OVERRIDES
  it("adds extra targets: the workspace's to every member, the crate's to the crate", () => {
    for (const name of ["backend-api", "model", "codegen", "testkit"]) {
      expect(graph.projects[name].targets["sqlx-prepare"]).toMatchObject({
        executor: "nx:run-commands",
        options: { command: "cargo sqlx prepare" },
      });
    }
    expect(graph.projects["backend-api"].targets.migrate).toMatchObject({
      executor: "nx:run-commands",
      options: { command: "cargo run -p api --bin migrate" },
    });
    expect(graph.projects.model.targets.migrate).toBeUndefined();
  });
});

describe("target tables over inferred targets", () => {
  it(
    'keep the inferred inputs where the list has "...", and accept the inferred executor',
    async () => {
      const table = (target: string) => `
[workspace.metadata.nx.project.targets.${target}]
executor = "${cargoExecutor}"
inputs = ["...", { env = "X" }]
`;
      const plain = await loadFixtureGraph("subfolder-workspace");
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "rust/Cargo.toml": (manifest) => `${manifest}${table("audit")}${table("update")}`,
          "rust/crates/model/Cargo.toml": (manifest) =>
            `${manifest}
[package.metadata.nx.targets.test]
executor = "${cargoExecutor}"
inputs = ["...", { env = "X" }]

[package.metadata.nx.targets.check.options]
features = ["extra"]
`,
        },
      });

      for (const target of ["audit", "update"]) {
        const inferred = plain.projects.rust.targets[target];
        expect(inferred.inputs?.length).toBeGreaterThan(0);
        expect(graph.projects.rust.targets[target]).toEqual({
          ...inferred,
          inputs: [...(inferred.inputs ?? []), { env: "X" }],
        });
      }
      const test = plain.projects.model.targets.test;
      expect(graph.projects.model.targets.test).toEqual({
        ...test,
        inputs: [...(test.inputs ?? []), { env: "X" }],
      });
      // An options key replaces only that option.
      expect(graph.projects.model.targets.check.options).toEqual({
        allTargets: true,
        features: ["extra"],
        ...pluginVersion,
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "make run continuous with readyWhen from the crate's table",
    async () => {
      const graph = await loadFixtureGraph("crate-shapes", {
        files: {
          "rust/crates/server/Cargo.toml": (manifest) =>
            `${manifest}
[package.metadata.nx.targets.run]
continuous = true
readyWhen = { port = 8080 }
`,
        },
      });

      expect(graph.projects.server.targets.run).toMatchObject({
        executor: "@convesoft/nx-rust:run",
        continuous: true,
        readyWhen: { port: 8080 },
      });
      expect(graph.projects.cli.targets.run.continuous).toBe(false);
    },
    HARNESS_TIMEOUT,
  );
});

describe("names and prefixes", () => {
  it(
    "put namePrefix in front of each member's package name, but not of a name of its own or of the workspace project",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "rust/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\nnamePrefix = "be-"\n`,
          "rust/crates/model/Cargo.toml": (manifest) =>
            `${manifest}\n[package.metadata.nx]\nname = "backend"\n`,
        },
      });

      expect(rootsByName(graph)).toEqual({
        "be-api": "rust/crates/api",
        "be-codegen": "rust/crates/codegen",
        "be-testkit": "rust/crates/testkit",
        backend: "rust/crates/model",
        rust: "rust",
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "take the workspace settings of a standalone crate from its own manifest",
    async () => {
      const graph = await loadFixtureGraph("standalone-crate", {
        files: {
          "tools/xtask/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace]\n\n[workspace.metadata.nx]\nnamePrefix = "x-"\ntags = ["tooling"]\n`,
        },
      });

      expect(rootOf(graph, "x-xtask")).toBe("tools/xtask");
      expect(graph.projects["x-xtask"].tags).toEqual(["tooling"]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "leave the name to a package.json that Nx reads, and keep the tags of both",
    async () => {
      const graph = await loadFixtureGraph("mixed-folders", {
        files: {
          "libs/rust/crates/addon/Cargo.toml": (manifest) =>
            `${manifest}\n[package.metadata.nx]\nname = "addon-crate"\ntags = ["lang:rust"]\n`,
          "libs/rust/crates/addon/package.json": (json) =>
            JSON.stringify({ ...JSON.parse(json), nx: { tags: ["lang:js"] } }),
        },
      });

      expect(graph.projects["addon-crate"]).toBeUndefined();
      const addon = graph.projects["@mixed/napi-addon"];
      expect(addon.root).toBe("libs/rust/crates/addon");
      expect(addon.tags).toEqual(expect.arrayContaining(["lang:js", "lang:rust"]));
    },
    HARNESS_TIMEOUT,
  );
});

// The settings of REQ-METADATA-OVERRIDES in a folder that also is a JS
// project, as Nx merges them. In mixed-folders,
// the crate napi-addon has a project.json and a package.json beside its
// manifest, and the workspace in libs/rust, whose root manifest defines no
// crate, a project.json.
describe("a folder that also is a JS project", () => {
  const extraTarget = 'executor = "nx:run-commands"\noptions = { command = "echo table" }\n';
  const folders = [
    {
      kind: "crate",
      root: "libs/rust/crates/addon",
      table: "[package.metadata.nx.targets.e2e]",
      // A cached target that its project.json narrows with inputs alone.
      narrowed: "check",
      executor: cargoExecutor,
    },
    {
      kind: "workspace project",
      root: "libs/rust",
      table: "[workspace.metadata.nx.project.targets.e2e]",
      narrowed: "doc",
      executor: "@convesoft/nx-rust:cargo-outputs",
    },
  ];

  /** The project at `root`, whatever name Nx gave it. */
  function projectAt(graph: FixtureGraph, root: string): FixtureGraph["projects"][string] {
    const project = Object.values(graph.projects).find((candidate) => candidate.root === root);
    expect(project).toBeDefined();
    return project!;
  }

  function withExtraTarget(folder: (typeof folders)[number]): FileChanges {
    return {
      [`${folder.root}/Cargo.toml`]: (manifest) => `${manifest}\n${folder.table}\n${extraTarget}`,
    };
  }

  it.each(folders)(
    "let the $kind's project.json replace an extra target",
    async (folder) => {
      const graph = await loadFixtureGraph("mixed-folders", {
        files: {
          ...withExtraTarget(folder),
          [`${folder.root}/project.json`]: JSON.stringify({
            targets: { e2e: { command: "echo project-json" } },
          }),
        },
      });

      const e2e = projectAt(graph, folder.root).targets!.e2e;
      expect(e2e.executor).toBe("nx:run-commands");
      expect(e2e.options).toMatchObject({ command: "echo project-json" });
    },
    HARNESS_TIMEOUT,
  );

  it.each(folders)(
    "let a script in the $kind's package.json replace an extra target",
    async (folder) => {
      const graph = await loadFixtureGraph("mixed-folders", {
        files: {
          ...withExtraTarget(folder),
          [`${folder.root}/package.json`]: (json) =>
            JSON.stringify({
              ...JSON.parse(json ?? '{ "name": "rust-root", "private": true }'),
              scripts: { e2e: "echo script" },
            }),
        },
      });

      const e2e = projectAt(graph, folder.root).targets!.e2e;
      expect(e2e.executor).toBe("nx:run-script");
      expect(e2e.options).toEqual({ script: "e2e" });
    },
    HARNESS_TIMEOUT,
  );

  it.each(folders)(
    "merge a project.json target with only inputs into the $kind's inferred target",
    async (folder) => {
      const inferred = projectAt(await loadFixtureGraph("mixed-folders"), folder.root).targets![
        folder.narrowed
      ];
      const graph = await loadFixtureGraph("mixed-folders", {
        files: {
          [`${folder.root}/project.json`]: JSON.stringify({
            targets: { [folder.narrowed]: { inputs: ["default"] } },
          }),
        },
      });

      const merged = projectAt(graph, folder.root).targets![folder.narrowed];
      // No warning of the guard either, which reaches the project's metadata.
      expect(JSON.stringify(projectAt(graph, folder.root).metadata ?? {})).not.toContain(
        "targetWarnings",
      );
      expect(merged.executor).toBe(folder.executor);
      expect(merged.inputs).toEqual(["default"]);
      expect(merged).toMatchObject({
        options: inferred.options,
        dependsOn: inferred.dependsOn,
        cache: inferred.cache,
        outputs: inferred.outputs,
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-MIXED-PROJECTS
  // @mara verifies REQ-TARGET-NAMES
  it.each([
    [
      "a project.json target",
      { "libs/rust/project.json": JSON.stringify({ targets: { digest: { command: "echo" } } }) },
      "nx:run-commands",
    ],
  ])(
    "reject %s that replaces the renamed lockfile task",
    async (_, files, executor) => {
      const error = await graphError("mixed-folders", {
        ...files,
        "nx.json": pluginOptions({ targetNames: { lockfile: "digest" } }),
      });
      expect(error).toContain(":digest");
      expect(error).toContain(executor);
      expect(error).toContain("targetNames.lockfile");
    },
    HARNESS_TIMEOUT,
  );
});

describe("name collisions after names and prefixes", () => {
  it(
    "offer namePrefix only for a crate without a name of its own",
    async () => {
      const message = await graphError("name-collision", {
        "rust/crates/api/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "api"\n`,
      });

      expect(message).toContain('nx-rust would give 2 projects the name "api"');
      expect(message).toContain(
        "- the crate api in rust/crates/api/Cargo.toml: change `name` under [package.metadata.nx] in that manifest.",
      );
      expect(message).toContain(
        "- the crate api in tools/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest, or `namePrefix` under [workspace.metadata.nx] in tools/api/Cargo.toml for every member of its workspace.",
      );
    },
    HARNESS_TIMEOUT,
  );

  it.each<[string, FileChanges, Record<string, string>]>([
    [
      "a name",
      {
        "tools/api/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "tool-api"\n`,
      },
      { api: "rust/crates/api", "tool-api": "tools/api", rust: "rust" },
    ],
    [
      "a prefix",
      {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx]\nnamePrefix = "rust-"\n`,
      },
      { "rust-api": "rust/crates/api", api: "tools/api", rust: "rust" },
    ],
  ])(
    "are resolved with %s",
    async (_setting, files, expected) => {
      const graph = await loadFixtureGraph("name-collision", { files });

      expect(rootsByName(graph)).toEqual(expected);
    },
    HARNESS_TIMEOUT,
  );
});

describe("graph-creation errors", () => {
  it.each<[string, FixtureName, FileChanges, string[]]>([
    [
      "an unknown key in a package table",
      "subfolder-workspace",
      { "rust/crates/api/Cargo.toml": appendTo('[package.metadata.nx]\nnamePrefix = "x-"') },
      [
        'rust/crates/api/Cargo.toml: nx-rust does not know the key "namePrefix" in [package.metadata.nx].',
        '"namePrefix" can be set in [workspace.metadata.nx] of a workspace\'s root manifest.',
      ],
    ],
    [
      "an invalid value",
      "subfolder-workspace",
      {
        "nx.json": pluginOptions({ testRunner: "jest" }),
      },
      [
        'nx.json: "testRunner" in the options of the @convesoft/nx-rust entry has to be "cargo" or "nextest", not "jest".',
      ],
    ],
    [
      "tags that are no list",
      "subfolder-workspace",
      { "rust/crates/model/Cargo.toml": appendTo('[package.metadata.nx]\ntags = "core"') },
      [
        'rust/crates/model/Cargo.toml: "tags" in [package.metadata.nx] has to be a list of tags, each a string that is not empty, not "core".',
      ],
    ],
    [
      'inputs without "..." on an inferred target',
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.test]\ninputs = [{ env = "X" }]',
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.test] sets "inputs" without "..." on the inferred target "test".',
        'Put "..." where the inferred inputs belong, such as inputs = ["...", { env = "DATABASE_URL" }].',
      ],
    ],
    [
      "a different executor on an inferred target",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.build]\nexecutor = "nx:run-commands"',
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.build] sets "executor" to "nx:run-commands" on the inferred target "build", which runs "@convesoft/nx-rust:cargo-outputs".',
        "To run something else, define a target under a name of its own.",
      ],
    ],
    [
      "a command on an inferred target",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          '[workspace.metadata.nx.project.targets.doc]\ncommand = "cargo doc"',
        ),
      },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.project.targets.doc] sets "command" on the inferred target "doc".',
        "To run another command, define a target under a name of its own.",
      ],
    ],
    ...(
      [
        [
          'options = "broken"',
          '"options" in [package.metadata.nx.targets.build] has to be a table, not "broken".',
        ],
        [
          "outputs = 3",
          '"outputs" in [package.metadata.nx.targets.build] has to be a list of strings, not 3.',
        ],
        [
          'continuous = "false"',
          '"continuous" in [package.metadata.nx.targets.build] has to be true or false, not "false".',
        ],
        [
          'inputs = ["...", { env = 1 }]',
          '"inputs" in [package.metadata.nx.targets.build] has to be a list of inputs, each a string or one of the input tables of Nx',
        ],
        [
          'dependsOn = [{ projects = ["web"] }]',
          '"dependsOn" in [package.metadata.nx.targets.build] has to be a list of dependencies',
        ],
        [
          'readyWhen = { port = 8080, url = "http://localhost:8080" }',
          '"readyWhen" in [package.metadata.nx.targets.build] has to be a table with one of the keys',
        ],
        [
          "configurations = { ci = 1 }",
          '"configurations" in [package.metadata.nx.targets.build] has to be a table of configurations, each a table of options, not {"ci":1}.',
        ],
      ] as const
    ).map(([field, message]): [string, FixtureName, FileChanges, string[]] => [
      `a target field of another type than Nx gives it: ${field}`,
      "subfolder-workspace",
      { "rust/crates/model/Cargo.toml": appendTo(`[package.metadata.nx.targets.build]\n${field}`) },
      [`rust/crates/model/Cargo.toml: ${message}`],
    ]),
    [
      "a project table in a root manifest that defines a crate",
      "two-workspaces",
      { "tools/Cargo.toml": appendTo('[workspace.metadata.nx.project]\nname = "toolbox"') },
      [
        "tools/Cargo.toml: [workspace.metadata.nx.project] configures the workspace project, but this root manifest defines a crate, which is the workspace project. Move its settings to [package.metadata.nx] in tools/Cargo.toml.",
      ],
    ],
  ])(
    "for %s",
    async (_case, fixture, files, expected) => {
      const message = await graphError(fixture, files);

      for (const text of expected) {
        expect(message).toContain(text);
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "accepts affectedTests = true on test where the workspace uses selection",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "rust/Cargo.toml": appendTo(
            '[workspace.metadata.nx]\ntestRunner = "nextest"\naffectedTests = true',
          ),
          "rust/crates/model/Cargo.toml": appendTo(
            "[package.metadata.nx.targets.test.options]\naffectedTests = true",
          ),
        },
      });

      expect(graph.projects.model.targets.test.options).toEqual({
        affectedTests: true,
        junitFolder: "junit",
        ...pluginVersion,
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "leaves the option junitFolder of a target that it does not infer",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "rust/Cargo.toml": appendTo('[workspace.metadata.nx]\ntestRunner = "nextest"'),
          "rust/crates/model/Cargo.toml": appendTo(
            '[package.metadata.nx.targets.e2e]\nexecutor = "nx:run-commands"\noptions = { command = "true", junitFolder = "own" }\nconfigurations.ci = { junitFolder = "own/ci" }',
          ),
        },
      });
      expect(graph.projects.model.targets.e2e).toMatchObject({
        options: { junitFolder: "own" },
        configurations: { ci: { junitFolder: "own/ci" } },
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "refuses the report folder, which only the plugin sets",
    async () => {
      const error = await graphError("subfolder-workspace", {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.test.options]\njunitFolder = "mine"',
        ),
      });
      expect(error).toContain(
        'sets the option "junitFolder", which only the plugin sets: it names the folder',
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails for affectedTests without the nextest runner, naming both options and where each comes from",
    async () => {
      const fromTable = await graphError("subfolder-workspace", {
        "rust/Cargo.toml": appendTo("[workspace.metadata.nx]\naffectedTests = true"),
      });
      expect(fromTable).toContain(
        'rust/Cargo.toml: affectedTests is true (from [workspace.metadata.nx] in rust/Cargo.toml), but testRunner is "cargo" (from the default): the selection of affected tests runs only with the nextest runner.',
      );
      const fromOptions = await graphError("subfolder-workspace", {
        "nx.json": pluginOptions({ testRunner: "cargo", affectedTests: true }),
      });
      expect(fromOptions).toContain(
        "rust/Cargo.toml: affectedTests is true (from the options of the plugin's entry in nx.json), but testRunner is \"cargo\" (from the options of the plugin's entry in nx.json)",
      );
      // A workspace table that turns selection off, or chooses nextest, settles it.
      await expect(
        loadFixtureGraph("subfolder-workspace", {
          files: {
            "nx.json": pluginOptions({ affectedTests: true }),
            "rust/Cargo.toml": appendTo('[workspace.metadata.nx]\ntestRunner = "nextest"'),
          },
        }),
      ).resolves.toBeDefined();
    },
    HARNESS_TIMEOUT,
  );
});

// Tests for Cargo metadata
// (REQ-UNKNOWN-METADATA-OPTIONS): each key under a target table's `options`
// or configurations that the target does not take fails graph creation.
describe("options in the target tables", () => {
  const testOptions =
    'The options that "test" takes are "features", "allFeatures", "noDefaultFeatures", "profile", "test" and "affectedTests".';
  const cargoOptions =
    'The options that @convesoft/nx-rust:cargo knows are "features", "allFeatures", "noDefaultFeatures", "profile", "targetTriple", "allTargets", "noDeps", "wasmTarget", "test" and "affectedTests".';

  // @mara verifies REQ-UNKNOWN-METADATA-OPTIONS
  it.each<[string, FixtureName, FileChanges, string[]]>([
    [
      "a key that the executor does not know in a package table's options",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.test.options]\ncoverage = true",
        ),
      },
      [
        `rust/crates/model/Cargo.toml: [package.metadata.nx.targets.test.options] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the inferred target "test", does not know. ${testOptions}`,
      ],
    ],
    [
      "options that the executor knows and the target does not take",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.test.options]\ntargetTriple = "x86_64-unknown-linux-gnu"',
        ),
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.build.configurations.all]\nallTargets = true",
        ),
      },
      [
        `rust/crates/model/Cargo.toml: [package.metadata.nx.targets.test.options] sets the option "targetTriple", which the inferred target "test" does not take. ${testOptions}`,
        'rust/Cargo.toml: [workspace.metadata.nx.targets.build.configurations.all] sets the option "allTargets", which the inferred target "build" does not take. The options that "build" takes are "features", "allFeatures", "noDefaultFeatures", "profile" and "targetTriple".',
      ],
    ],
    [
      "pluginVersion, which only the plugin sets, in options and in a configuration",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.build.options]\npluginVersion = "0.0.0"',
        ),
        "rust/Cargo.toml": appendTo(
          '[workspace.metadata.nx.targets.test.configurations.ci]\npluginVersion = "0.0.0"',
        ),
      },
      [
        `rust/crates/model/Cargo.toml: [package.metadata.nx.targets.build.options] sets the option "pluginVersion", which only the plugin sets: it carries the plugin's version into the cache key, and a value set by hand would replace it, so that Nx could restore results of another version of the plugin. Remove it.`,
        'rust/Cargo.toml: [workspace.metadata.nx.targets.test.configurations.ci] sets the option "pluginVersion", which only the plugin sets',
      ],
    ],
    [
      "an extra target that names the plugin's executor",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          `[package.metadata.nx.targets.release-build]\nexecutor = "${cargoExecutor}"\noptions = { release = true }`,
        ),
      },
      [
        `rust/crates/model/Cargo.toml: [package.metadata.nx.targets.release-build.options] sets the option "release", which @convesoft/nx-rust:cargo, the executor of the target "release-build", does not know. ${cargoOptions} @convesoft/nx-rust:cargo runs only the targets that nx-rust infers; to run another cargo command, define a target with a "command" instead.`,
      ],
    ],
  ])(
    "fails graph creation for %s",
    async (_case, fixture, files, expected) => {
      const message = await graphError(fixture, files);

      for (const text of expected) {
        expect(message).toContain(text);
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "accepts the options that each target takes, and leaves other executors' options to Nx",
    async () => {
      const graph = await loadFixtureGraph("crate-shapes", {
        files: {
          "nx.json": pluginOptions({ targetNames: { check: "typecheck" } }),
          "rust/Cargo.toml": appendTo(
            [
              "[workspace.metadata.nx.targets.build.options]",
              'features = ["fast"]',
              "allFeatures = false",
              "noDefaultFeatures = true",
              'profile = "release"',
              'targetTriple = "x86_64-unknown-linux-gnu"',
              "",
              "[workspace.metadata.nx.targets.typecheck.configurations.quick]",
              "allTargets = false",
              "",
              "[workspace.metadata.nx.project.targets.doc.options]",
              "noDeps = false",
              "",
              "[workspace.metadata.nx.targets.serve]",
              'executor = "nx:run-commands"',
              'options = { commands = ["true"], parallel = false }',
            ].join("\n"),
          ),
          "rust/crates/core/Cargo.toml": appendTo(
            [
              "[package.metadata.nx.targets.test.options]",
              "affectedTests = false",
              "",
              "[package.metadata.nx.targets.lint.configurations.ci]",
              "allTargets = true",
              "",
              "[package.metadata.nx.targets.release-build]",
              `executor = "${cargoExecutor}"`,
              "options = { allTargets = true }",
              "",
              "[package.metadata.nx.targets.sqlx-prepare]",
              'command = "cargo sqlx prepare"',
              'options = { cwd = "rust", release = true }',
              "",
              // Replaces the workspace's serve, whose options Nx drops with it.
              "[package.metadata.nx.targets.serve]",
              `executor = "${cargoExecutor}"`,
            ].join("\n"),
          ),
          "rust/crates/server/Cargo.toml": appendTo(
            '[package.metadata.nx.targets.run.options]\nbin = "migrate"\nprofile = "release"\nargs = "--port 3000"',
          ),
          "rust/crates/perf/Cargo.toml": appendTo(
            '[package.metadata.nx.targets.bench.options]\nfeatures = ["fast"]',
          ),
        },
      });
      const { projects } = graph;

      expect(projects["core-lib"].targets.build.options).toMatchObject({
        features: ["fast"],
        allFeatures: false,
        noDefaultFeatures: true,
        profile: "release",
        targetTriple: "x86_64-unknown-linux-gnu",
      });
      expect(projects.cli.targets.typecheck.configurations).toMatchObject({
        quick: { allTargets: false },
      });
      expect(projects.rust.targets.doc.options).toMatchObject({ noDeps: false });
      expect(projects["core-lib"].targets.test.options).toMatchObject({ affectedTests: false });
      expect(projects["core-lib"].targets.lint.configurations).toMatchObject({
        ci: { allTargets: true },
      });
      expect(projects["core-lib"].targets["release-build"]).toMatchObject({
        executor: cargoExecutor,
        options: { allTargets: true },
      });
      expect(projects["core-lib"].targets["sqlx-prepare"].options).toMatchObject({
        release: true,
      });
      expect(projects.cli.targets.serve.options).toMatchObject({ parallel: false });
      expect(projects["core-lib"].targets.serve.executor).toBe(cargoExecutor);
      expect(projects["core-lib"].targets.serve.options).toEqual({});
      expect(projects.server.targets.run.options).toMatchObject({
        bin: "migrate",
        profile: "release",
        args: "--port 3000",
      });
      expect(projects.perf.targets.bench.options).toMatchObject({ features: ["fast"] });
    },
    HARNESS_TIMEOUT,
  );
});

describe("per-workspace settings", () => {
  // The root workspace takes them from the plugin options, tools from its table.
  const settings: FileChanges = {
    "nx.json": pluginOptions({ testRunner: "nextest", affectedTests: true }),
    "tools/Cargo.toml": appendTo(
      '[workspace.metadata.nx]\ntestRunner = "cargo"\naffectedTests = false',
    ),
  };
  /** Sets affectedTests = true among the options of test in the crate whose manifest is `manifest`. */
  const affectedTestsOn = (manifest: string): FileChanges => ({
    [manifest]: appendTo("[package.metadata.nx.targets.test.options]\naffectedTests = true"),
  });

  it(
    "take a workspace's per-workspace settings from its table, and elsewhere from the plugin options",
    async () => {
      // A test that nextest runs hashes the workspace's .config/nextest.toml,
      // and only a workspace that uses the selection of affected tests takes
      // affectedTests = true among the options of test.
      const graph = await loadFixtureGraph("two-workspaces", {
        files: { ...settings, ...affectedTestsOn("crates/app/Cargo.toml") },
      });

      expect(graph.projects.app.targets.test.inputs).toContain(
        "{workspaceRoot}/.config/nextest.toml",
      );
      expect(JSON.stringify(graph.projects.scaffold.targets.test.inputs)).not.toContain(
        "nextest.toml",
      );
      expect(graph.projects.app.targets.test.options).toMatchObject({ affectedTests: true });

      const message = await graphError("two-workspaces", {
        ...settings,
        ...affectedTestsOn("tools/scaffold/Cargo.toml"),
      });
      expect(message).toContain(
        'tools/scaffold/Cargo.toml: [package.metadata.nx.targets.test.options] sets "affectedTests" to true, but the Cargo workspace in tools/Cargo.toml does not use the selection of affected tests',
      );
    },
    HARNESS_TIMEOUT,
  );
});

describe("several entries of the plugin", () => {
  /** nx.json with one entry per argument: `"plain"` for the plugin's name alone, an object for the rest of an entry. */
  const entries =
    (...given: (object | "plain")[]) =>
    (nxJson: string) => {
      const config = JSON.parse(nxJson);
      const [first] = config.plugins;
      const plugin = typeof first === "string" ? first : first.plugin;
      return JSON.stringify({
        ...config,
        plugins: given.map((entry) => (entry === "plain" ? plugin : { plugin, ...entry })),
      });
    };
  const rustEntry = { include: ["rust/**"] };
  /** The second paragraph of the refusal of a workspace in a subfolder. */
  const remedy = (folder: string) =>
    `A Cargo workspace belongs to one entry of the plugin. Give all but one of these entries an "exclude" that leaves out the workspace, such as "${folder}/**", or narrow their "include", so that one entry receives all its manifests.`;
  /** The refusal for rust/ in shared-executables, where `what` lists what each entry receives. */
  const rustRefusal = (listed: string, what: string, all = "both") =>
    `nx-rust: the entries ${listed} of @convesoft/nx-rust in nx.json ${all} receive manifests of the Cargo workspace in rust/ (${what}), so that each would create projects of that workspace with its own options, which Nx would merge.\n${remedy("rust")}`;
  const everyRustManifest = (index: number) =>
    `plugins[${index}] receives rust/Cargo.toml and 3 more of its manifests`;
  const issueRefusal = rustRefusal(
    "plugins[0] and plugins[1]",
    `${everyRustManifest(0)}, ${everyRustManifest(1)}`,
  );

  it.each<[string, (nxJson: string) => string, string[]]>([
    [
      "entries that split the workspace, the root manifest to one and the members to the other",
      entries({ exclude: ["rust/crates/**"] }, rustEntry),
      [
        rustRefusal(
          "plugins[0] and plugins[1]",
          `plugins[0] receives rust/Cargo.toml, ${everyRustManifest(1)}`,
        ),
      ],
    ],
    [
      "two identical entries, for each workspace",
      entries({}, {}),
      [
        issueRefusal,
        "nx-rust: the entries plugins[0] and plugins[1] of @convesoft/nx-rust in nx.json both receive manifests of the Cargo workspace in tools/ (plugins[0] receives tools/Cargo.toml, plugins[1] receives tools/Cargo.toml)",
      ],
    ],
  ])(
    "fail for %s",
    async (_case, nxJson, expected) => {
      const message = await graphError("shared-executables", { "nx.json": nxJson });

      for (const paragraph of expected) {
        expect(message).toContain(paragraph);
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each<[string, object]>([
    [
      "an exclude of the root manifest and every member",
      { exclude: ["rust/Cargo.toml", "rust/crates/**"] },
    ],
    ["an include of every file but rust/", { include: ["**", "!rust/**"] }],
  ])(
    "pass for %s beside the entry for rust/",
    async (_case, first) => {
      const graph = await loadFixtureGraph("shared-executables", {
        files: { "nx.json": entries(first, rustEntry) },
      });

      expect(Object.keys(graph.projects).sort()).toEqual([
        "alpha",
        "beta",
        "gamma",
        "rust",
        "tools",
      ]);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "leave alone entries that receive manifests of different workspaces, with different options",
    async () => {
      const graph = await loadFixtureGraph("two-workspaces", {
        files: {
          "nx.json": pluginEntries(
            { include: ["Cargo.toml", "crates/**"], options: { testRunner: "cargo" } },
            { include: ["tools/**"], options: { testRunner: "nextest" } },
          ),
        },
      });

      expect(Object.keys(graph.projects).sort()).toEqual([
        "app",
        "cargo-workspace",
        "scaffold",
        "tools",
        "util",
      ]);
    },
    HARNESS_TIMEOUT,
  );
});

describe("tasks of targets that the tables configure", () => {
  /** Runs Nx in a fixture copy with static output, its colours removed. */
  async function run(
    workspace: FixtureWorkspace,
    args: string[],
  ): Promise<{ status: number | null; output: string }> {
    const { status, output } = await workspace.nx([...args, "--output-style=static"]);
    return { status, output: withoutColours(output) };
  }

  /** The cargo calls of tasks: every logged call but graph creation's `cargo metadata`. */
  // The cargo calls of tasks, without graph creation's and the lockfile task's.
  function taskCalls(workspace: FixtureWorkspace): { cwd: string; args: string[] }[] {
    return workspace
      .cargoCalls()
      .filter(
        (call) =>
          call.args[0] !== "metadata" &&
          !(call.args[0] === "update" && call.args[1] === "--workspace"),
      );
  }

  it(
    "run check, renamed to typecheck, and lint without --all-targets where a crate's table sets allTargets = false",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        "nx.json": pluginOptions({ targetNames: { check: "typecheck" } }),
        "rust/crates/core/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.typecheck.options]\nallTargets = false\n\n[package.metadata.nx.targets.lint.options]\nallTargets = false",
        ),
      });
      try {
        for (const task of ["core-lib:typecheck", "core-lib:lint", "cli:typecheck"]) {
          const result = await run(workspace, ["run", task]);
          expectStatus(result, 0, task);
        }

        expect(taskCalls(workspace)).toEqual([
          { cwd: "rust", args: workspaceArgs("check", [], false) },
          { cwd: "rust", args: workspaceArgs("clippy", [], false) },
          // A crate without the table keeps the inferred option.
          { cwd: "rust", args: workspaceArgs("check") },
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "apply a workspace table named like an inferred target only to the members that have it, and define extra targets elsewhere",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        "rust/Cargo.toml": appendTo(
          `[workspace.metadata.nx.targets.hello]\ncommand = "echo hello from {projectName}"\n\n[workspace.metadata.nx.targets.bench]\nexecutor = "${cargoExecutor}"\noptions = { features = ["fast"] }`,
        ),
        // A crate's own table still defines an extra target.
        "rust/crates/cli/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.bench]\ncommand = "echo cli bench"',
        ),
      });
      try {
        const { projects } = await workspace.graph();
        const hello = await run(workspace, ["run", "core-lib:hello"]);

        expect(projects.perf.targets.bench).toMatchObject({
          executor: cargoExecutor,
          options: { features: ["fast"] },
          metadata: { cargo: { target: "bench" } },
        });
        // core-lib has no bench target, and the workspace's table gives it none.
        expect(projects["core-lib"].targets.bench).toBeUndefined();
        expect(projects.server.targets.bench).toBeUndefined();
        expect(projects.cli.targets.bench).toMatchObject({
          executor: "nx:run-commands",
          options: { command: "echo cli bench" },
        });
        for (const name of ["core-lib", "cli", "server", "perf", "internal"]) {
          expect(projects[name].targets.hello).toMatchObject({ executor: "nx:run-commands" });
        }
        expectStatus(hello, 0);
        expect(hello.output).toContain("hello from core-lib");
        expect(taskCalls(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "run test with a custom Cargo profile that a crate's table sets",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/Cargo.toml": appendTo('[profile.review]\ninherits = "test"'),
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.test.options]\nprofile = "review"',
        ),
      });
      try {
        const result = await run(workspace, ["run", "model:test"]);

        expectStatus(result, 0);
        // Every step of the group passes the profile.
        expect(taskCalls(workspace).map((call) => withoutRunner(call.args.join(" ")))).toEqual(
          workspaceTestSteps(["--profile", "review"]),
        );
        expect(existsSync(join(workspace.root, "rust", "target", "review"))).toBe(true);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

/** The root of the project called `name`. */
function rootOf(graph: FixtureGraph, name: string): string | undefined {
  return graph.projects[name]?.root;
}

/** Every project's root, by name. */
function rootsByName(graph: FixtureGraph): Record<string, string> {
  return Object.fromEntries(
    Object.entries(graph.projects).map(([name, project]) => [name, project.root]),
  );
}

/** Appends `text` to a manifest. */
function appendTo(text: string): (manifest: string) => string {
  return (manifest) => `${manifest}\n${text}\n`;
}

/** Sets the options of the plugin's entry in a fixture copy's `nx.json`. */
function pluginOptions(options: object): (nxJson: string) => string {
  return pluginEntries({ options });
}

/** Replaces the plugin's entries with one entry per argument, each naming the plugin under test. */
function pluginEntries(...entries: object[]): (nxJson: string) => string {
  return (nxJson) => {
    const config = JSON.parse(nxJson);
    const [first] = config.plugins;
    const plugin = typeof first === "string" ? first : first.plugin;
    return JSON.stringify({ ...config, plugins: entries.map((entry) => ({ plugin, ...entry })) });
  };
}

/** The message that graph creation with the variables `env` fails with. */
async function graphError(
  fixture: FixtureName,
  files: FileChanges,
  env: Env = {},
): Promise<string> {
  return loadFixtureGraph(fixture, { files, env }).then(
    () => {
      throw new Error("Graph creation succeeded");
    },
    (error: Error) => {
      expect(error).toBeInstanceOf(GraphCreationError);
      return error.message;
    },
  );
}
