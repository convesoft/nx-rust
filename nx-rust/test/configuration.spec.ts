import type { CreateNodesContext } from "@nx/devkit";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin = require("../src");
import { nxGraphInternals } from "../src/graph/nx-internals";
import type { CargoProject } from "../src/graph/projects";
import { registrationOf } from "../src/graph/registration";
import {
  type Env,
  FileChanges,
  FixtureGraph,
  FixtureName,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  packageSpec,
  pluginSourceEntry,
  pluginWorkers,
  testEnvironment,
  withoutColours,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
  hakariSetup,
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

// @mara verifies REQ-METADATA-OVERRIDES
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

  it("names a crate by its own table and leaves the others' names", () => {
    expect(rootOf(graph, "backend-api")).toBe("rust/crates/api");
    expect(graph.projects.api).toBeUndefined();
    expect(rootOf(graph, "model")).toBe("rust/crates/model");
  });

  it("gives a crate its workspace's tags and its own, and the others the workspace's", () => {
    expect(graph.projects["backend-api"].tags).toEqual(["lang:rust", "scope:backend"]);
    expect(graph.projects.model.tags).toEqual(["lang:rust"]);
  });

  it("adds the implicit dependencies of both tables to a crate", () => {
    expect(graph.projects["backend-api"].implicitDependencies).toEqual(["web", "codegen-js"]);
    expect(graph.projects.model.implicitDependencies).toEqual(["web"]);
    const targetsOf = (source: string) =>
      graph.dependencies.filter((edge) => edge.source === source).map((edge) => edge.target);
    expect(targetsOf("backend-api")).toEqual(
      expect.arrayContaining(["web", "codegen-js", "model"]),
    );
    expect(targetsOf("model")).toEqual(["web"]);
  });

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

  it("configures the workspace project with its own table, beside the workspace's tags", () => {
    const project = graph.projects["rust-tools"];
    expect(project.root).toBe("rust");
    expect(graph.projects.rust).toBeUndefined();
    expect(project.tags).toEqual(["lang:rust", "scope:tooling"]);
    expect(project.targets.doc.options).toEqual({ noDeps: false, ...pluginVersion });
    expect(project.targets.coverage).toMatchObject({
      executor: "nx:run-commands",
      options: { command: "cargo llvm-cov" },
    });
    // The workspace table's targets and implicit dependencies are the members'.
    expect(project.targets["sqlx-prepare"]).toBeUndefined();
    expect(project.targets.test).toBeUndefined();
    expect(project.implicitDependencies ?? []).toEqual([]);
  });
});

describe("target tables over inferred targets", () => {
  it(
    "address a target renamed by targetNames under its new name",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "nx.json": pluginOptions({ targetNames: { check: "typecheck" } }),
          "rust/crates/model/Cargo.toml": (manifest) =>
            `${manifest}
[package.metadata.nx.targets.typecheck.options]
allTargets = false
`,
        },
      });

      expect(graph.projects.model.targets.typecheck).toMatchObject({
        executor: cargoExecutor,
        options: { allTargets: false },
        metadata: { cargo: { target: "check" } },
      });
      expect(graph.projects.model.targets.check).toBeUndefined();
      expect(graph.projects.api.targets.typecheck.options).toEqual({
        allTargets: true,
        ...pluginVersion,
      });
    },
    HARNESS_TIMEOUT,
  );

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
    "accept each field of an Nx target with the type that Nx gives it",
    async () => {
      const graph = await loadFixtureGraph("subfolder-workspace", {
        files: {
          "web/project.json": JSON.stringify({
            name: "web",
            targets: { build: { command: "true" } },
          }),
          "rust/crates/model/Cargo.toml": appendTo(
            [
              "[package.metadata.nx.targets.serve]",
              'command = "cargo run -p model"',
              "cache = false",
              "continuous = true",
              "parallelism = true",
              'defaultConfiguration = "local"',
              'outputs = ["{projectRoot}/out"]',
              "syncGenerators = []",
              'inputs = ["default", { env = "PORT" }, { runtime = "node -v" }, { fileset = "{projectRoot}/static/**", includeIgnored = true }, { externalDependencies = [] }, { input = "default", projects = ["web"] }, { dependentTasksOutputFiles = "**/*.json", transitive = true }, { json = "{projectRoot}/config.json", fields = ["port"] }]',
              'dependsOn = ["^build", { target = "build", projects = ["web"], params = "forward", waitFor = "started" }, { target = "build", dependencies = true }]',
              'readyWhen = { port = 8080, host = "localhost", timeout = 1000 }',
              'options = { cwd = "rust" }',
              'configurations = { local = { env = { MODE = "local" } } }',
              'metadata = { description = "Serves the model" }',
            ].join("\n"),
          ),
        },
      });

      expect(graph.projects.model.targets.serve).toMatchObject({
        executor: "nx:run-commands",
        continuous: true,
        readyWhen: { port: 8080, host: "localhost", timeout: 1000 },
        defaultConfiguration: "local",
        outputs: ["{projectRoot}/out"],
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
    "put namePrefix in front of the crate of a root manifest",
    async () => {
      const graph = await loadFixtureGraph("two-workspaces", {
        files: {
          "tools/Cargo.toml": (manifest) =>
            `${manifest}\n[workspace.metadata.nx]\nnamePrefix = "be-"\n`,
        },
      });

      expect(rootOf(graph, "be-tools")).toBe("tools");
      expect(rootOf(graph, "be-scaffold")).toBe("tools/scaffold");
      expect(rootOf(graph, "app")).toBe("crates/app");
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
    [
      "a package.json script",
      {
        "libs/rust/package.json": JSON.stringify({
          name: "rust-root",
          private: true,
          scripts: { digest: "echo" },
        }),
      },
      "nx:run-script",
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

  it(
    "name both remedies where a prefix makes the collision",
    async () => {
      const message = await graphError("subfolder-workspace", {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx]\nnamePrefix = "be-"\n`,
        "rust/crates/model/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "be-api"\n`,
      });

      expect(message).toContain('nx-rust would give 2 projects the name "be-api"');
      expect(message).toContain(
        "- the crate api in rust/crates/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest, or `namePrefix` under [workspace.metadata.nx] in rust/Cargo.toml for every member of its workspace.",
      );
      expect(message).toContain(
        "- the crate model in rust/crates/model/Cargo.toml: change `name` under [package.metadata.nx] in that manifest.",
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
    [
      "the name of the workspace project",
      {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx.project]\nname = "rust-workspace"\n`,
        "rust/crates/api/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "rust"\n`,
        "tools/api/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "tool-api"\n`,
      },
      { rust: "rust/crates/api", "tool-api": "tools/api", "rust-workspace": "rust" },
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
      "a misspelt key in a workspace table",
      "subfolder-workspace",
      { "rust/Cargo.toml": appendTo('[workspace.metadata.nx]\ntestrunner = "nextest"') },
      [
        'rust/Cargo.toml: nx-rust does not know the key "testrunner" in [workspace.metadata.nx]. Did you mean "testRunner"?',
      ],
    ],
    [
      "a key of an Nx project in a workspace table",
      "subfolder-workspace",
      { "rust/Cargo.toml": appendTo('[workspace.metadata.nx]\nroot = "rust"') },
      ['rust/Cargo.toml: nx-rust does not know the key "root" in [workspace.metadata.nx].'],
    ],
    [
      "an unknown key in the project table",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          '[workspace.metadata.nx.project]\nimplicitDependencies = ["web"]',
        ),
      },
      [
        'rust/Cargo.toml: nx-rust does not know the key "implicitDependencies" in [workspace.metadata.nx.project].',
        'The keys it knows there are "name", "tags" and "targets".',
      ],
    ],
    [
      "an unknown key in the plugin options",
      "subfolder-workspace",
      { "nx.json": pluginOptions({ testrunner: "nextest", namePrefix: "x-" }) },
      [
        'nx.json: nx-rust does not know the key "testrunner" in the options of the @convesoft/nx-rust entry. Did you mean "testRunner"?',
        'nx.json: nx-rust does not know the key "namePrefix" in the options of the @convesoft/nx-rust entry.',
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
      'inputs without "..." in a workspace table, once for every member',
      "subfolder-workspace",
      { "rust/Cargo.toml": appendTo('[workspace.metadata.nx.targets.lint]\ninputs = ["default"]') },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.targets.lint] sets "inputs" without "..." on the inferred target "lint".',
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
      "affectedTests = true among the options of test, without the setting",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.test.options]\naffectedTests = true",
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.test.options] sets "affectedTests" to true, but the Cargo workspace in rust/Cargo.toml does not use the selection of affected tests',
        "Remove it, or turn selection on with affectedTests = true under [workspace.metadata.nx] in rust/Cargo.toml.",
      ],
    ],
    [
      "affectedTests = true in a configuration of test, without the setting",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.test.configurations.ci]\naffectedTests = true",
        ),
      },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.targets.test.configurations.ci] sets "affectedTests" to true',
      ],
    ],
    [
      "implicitDependencies entries starting with !, naming a Cargo dependency and naming none",
      "subfolder-workspace",
      {
        "rust/crates/api/Cargo.toml": appendTo(
          '[package.metadata.nx]\nimplicitDependencies = ["!model", "!nothing"]',
        ),
      },
      [
        'rust/crates/api/Cargo.toml: "implicitDependencies" in [package.metadata.nx] has the entries "!model" and "!nothing", but the key only adds dependencies, so an entry starting with "!" is an error, whatever it names.',
        "Remove them; nx-rust keeps the edge of every Cargo dependency.",
      ],
    ],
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
    "names a workspace table's problem once, though every member has the table",
    async () => {
      const message = await graphError("subfolder-workspace", {
        "rust/Cargo.toml": appendTo('[workspace.metadata.nx.targets.lint]\ninputs = ["default"]'),
      });

      // Nx repeats a plugin's error once in its summary; four members would give eight.
      expect(message.split('[workspace.metadata.nx.targets.lint] sets "inputs"').length - 1).toBe(
        2,
      );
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
        ...pluginVersion,
      });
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

  it(
    "fails for affectedTests = true on test from targetDefaults, without the setting",
    async () => {
      // With the plugin in a worker, as in Nx's default mode: the check in
      // createDependencies reads what createNodes recorded.
      const message = await graphError(
        "subfolder-workspace",
        {
          "nx.json": (json) =>
            JSON.stringify({
              ...JSON.parse(json),
              targetDefaults: { test: { options: { affectedTests: true } } },
            }),
        },
        pluginWorkers,
      );

      expect(message).toContain(
        'The target "test" of the project "model" (rust/crates/model/Cargo.toml) sets "affectedTests" to true among its options, but the Cargo workspace in rust/Cargo.toml does not use the selection of affected tests',
      );
      expect(message).toContain(
        "Remove it there, or turn selection on with affectedTests = true under [workspace.metadata.nx] in rust/Cargo.toml.",
      );
    },
    HARNESS_TIMEOUT,
  );
});

// Tests for Cargo metadata
// (REQ-UNKNOWN-METADATA-OPTIONS): each key under a target table's `options`
// or configurations that the target does not take fails graph creation.
// @mara verifies REQ-UNKNOWN-METADATA-OPTIONS
describe("options in the target tables", () => {
  const testOptions =
    'The options that "test" takes are "features", "allFeatures", "noDefaultFeatures", "profile", "test" and "affectedTests".';
  const cargoOptions =
    'The options that @convesoft/nx-rust:cargo knows are "features", "allFeatures", "noDefaultFeatures", "profile", "targetTriple", "allTargets", "noDeps", "wasmTarget", "test" and "affectedTests".';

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
      "a key that the executor does not know in a workspace table's options",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.test.options]\ncoverage = true",
        ),
      },
      [
        `rust/Cargo.toml: [workspace.metadata.nx.targets.test.options] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the inferred target "test", does not know. ${testOptions}`,
      ],
    ],
    [
      "a key that the executor does not know in a configuration of a package table",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.test.configurations.ci]\ncoverage = true",
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.test.configurations.ci] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the inferred target "test", does not know.',
      ],
    ],
    [
      "a key that the executor does not know in a configuration of a workspace table",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.test.configurations.ci]\ncoverage = true",
        ),
      },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.targets.test.configurations.ci] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the inferred target "test", does not know.',
      ],
    ],
    [
      "keys that the executor does not know in the project table of a root manifest without a crate",
      "subfolder-workspace",
      {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.project.targets.doc.options]\nopen = true\n\n[workspace.metadata.nx.project.targets.doc.configurations.ci]\ndocumentPrivateItems = true",
        ),
      },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.project.targets.doc.options] sets the option "open", which @convesoft/nx-rust:cargo-outputs, the executor of the inferred target "doc", does not know. The options that "doc" takes are "features", "allFeatures", "noDefaultFeatures", "profile", "targetTriple" and "noDeps".',
        'rust/Cargo.toml: [workspace.metadata.nx.project.targets.doc.configurations.ci] sets the option "documentPrivateItems", which @convesoft/nx-rust:cargo-outputs, the executor of the inferred target "doc", does not know.',
      ],
    ],
    [
      // The option was renamed to wasmTarget before anything was published, so
      // the old name has no alias and is unknown like any other name.
      "the former name jsFlavour of wasm-build's option wasmTarget",
      "wasm-packages",
      {
        "rust/crates/codec/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.wasm-build.options]\njsFlavour = "web"',
        ),
      },
      [
        'rust/crates/codec/Cargo.toml: [package.metadata.nx.targets.wasm-build.options] sets the option "jsFlavour", which @convesoft/nx-rust:cargo-outputs, the executor of the inferred target "wasm-build", does not know. The options that "wasm-build" takes are "features", "allFeatures", "noDefaultFeatures", "profile" and "wasmTarget".',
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
      "options of an inferred target that targetNames renames",
      "subfolder-workspace",
      {
        "nx.json": pluginOptions({ targetNames: { check: "typecheck" } }),
        "rust/crates/model/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.typecheck.options]\nworkspace = true\n\n[package.metadata.nx.targets.typecheck.configurations.docs]\nnoDeps = true",
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.typecheck.options] sets the option "workspace", which @convesoft/nx-rust:cargo, the executor of the inferred target "check", named "typecheck" by targetNames, does not know. The options that "typecheck" takes are "features", "allFeatures", "noDefaultFeatures", "profile", "targetTriple" and "allTargets".',
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.typecheck.configurations.docs] sets the option "noDeps", which the inferred target "check", named "typecheck" by targetNames, does not take.',
      ],
    ],
    [
      "a misspelt option",
      "subfolder-workspace",
      {
        "rust/crates/model/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.build.options]\nno-default-features = true",
        ),
      },
      [
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.build.options] sets the option "no-default-features", which @convesoft/nx-rust:cargo-outputs, the executor of the inferred target "build", does not know. Did you mean "noDefaultFeatures"?',
      ],
    ],
    [
      "an option of the cargo executor on run, whose executor does not know it",
      "crate-shapes",
      {
        "rust/crates/server/Cargo.toml": appendTo(
          "[package.metadata.nx.targets.run.options]\nallTargets = true",
        ),
      },
      [
        'rust/crates/server/Cargo.toml: [package.metadata.nx.targets.run.options] sets the option "allTargets", which @convesoft/nx-rust:run, the executor of the inferred target "run", does not know.',
      ],
    ],
    [
      "a workspace table under an inferred name, for the members that have the target",
      "crate-shapes",
      { "rust/Cargo.toml": appendTo("[workspace.metadata.nx.targets.bench.options]\nwarmUp = 3") },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.targets.bench.options] sets the option "warmUp", which @convesoft/nx-rust:cargo, the executor of the inferred target "bench", does not know.',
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
      "an extra target whose executor the workspace table gives, with options in the crate's table",
      "crate-shapes",
      {
        "rust/Cargo.toml": appendTo(
          `[workspace.metadata.nx.targets.extra]\nexecutor = "${cargoExecutor}"`,
        ),
        "rust/crates/core/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.extra.options]\ncoverage = true\npluginVersion = "0.0.0"',
        ),
      },
      [
        'rust/crates/core/Cargo.toml: [package.metadata.nx.targets.extra.options] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the target "extra", does not know.',
        'rust/crates/core/Cargo.toml: [package.metadata.nx.targets.extra.options] sets the option "pluginVersion", which only the plugin sets',
      ],
    ],
    [
      "an extra target whose executor the workspace table gives, with a configuration in the crate's table",
      "crate-shapes",
      {
        "rust/Cargo.toml": appendTo(
          `[workspace.metadata.nx.targets.extra]\nexecutor = "${cargoExecutor}"`,
        ),
        "rust/crates/core/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.extra.configurations.ci]\ncoverage = true\npluginVersion = "0.0.0"',
        ),
      },
      [
        'rust/crates/core/Cargo.toml: [package.metadata.nx.targets.extra.configurations.ci] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the target "extra", does not know.',
        'rust/crates/core/Cargo.toml: [package.metadata.nx.targets.extra.configurations.ci] sets the option "pluginVersion", which only the plugin sets',
      ],
    ],
    [
      "an extra target whose executor the crate's table gives, with options in the workspace table",
      "crate-shapes",
      {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.extra.options]\ncoverage = true",
        ),
        "rust/crates/core/Cargo.toml": appendTo(
          `[package.metadata.nx.targets.extra]\nexecutor = "${cargoExecutor}"`,
        ),
      },
      [
        'rust/Cargo.toml: [workspace.metadata.nx.targets.extra.options] sets the option "coverage", which @convesoft/nx-rust:cargo, the executor of the target "extra", does not know.',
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
    "names a workspace table's unknown option once, though every member has the table",
    async () => {
      const message = await graphError("subfolder-workspace", {
        "rust/Cargo.toml": appendTo(
          "[workspace.metadata.nx.targets.test.options]\ncoverage = true",
        ),
      });

      // Nx repeats a plugin's error once in its summary; four members would give eight.
      expect(message.split('sets the option "coverage"').length - 1).toBe(2);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "leaves the options of an inferred target that the table gives another executor to that error",
    async () => {
      const message = await graphError("subfolder-workspace", {
        "rust/crates/model/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.build]\nexecutor = "nx:run-commands"\noptions = { commands = ["true"] }',
        ),
      });

      expect(message).toContain(
        'rust/crates/model/Cargo.toml: [package.metadata.nx.targets.build] sets "executor" to "nx:run-commands" on the inferred target "build"',
      );
      expect(message).not.toContain("sets the option");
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
    "take featureUnification from the workspace table over the plugin options, as its effect on the targets shows",
    async () => {
      // tools/ has a cargo-hakari configuration that passes every check, so
      // that the plugin options' hakari gives it hakari-check; its table's
      // workspace-build takes it away. The root workspace, without a
      // configuration, falls back from the options' hakari.
      const hakari: FileChanges = {
        "nx.json": pluginOptions({ featureUnification: "hakari" }),
        "tools/Cargo.toml": (manifest) =>
          (manifest ?? "").replace('members = ["scaffold"]', 'members = ["scaffold", "hack"]'),
        ...hakariSetup("tools", "hack"),
      };
      const fromOptions = await loadFixtureGraph("two-workspaces", { files: hakari });
      expect(fromOptions.projects.tools.targets["hakari-check"]).toBeDefined();
      expect(fromOptions.projects.scaffold.targets.test.inputs).toContain(
        "{workspaceRoot}/tools/.config/hakari.toml",
      );
      expect(fromOptions.projects.app.targets.test.dependsOn).toHaveLength(1);

      const fromTable = await loadFixtureGraph("two-workspaces", {
        files: {
          ...hakari,
          "tools/Cargo.toml": (manifest) =>
            `${(manifest ?? "").replace('members = ["scaffold"]', 'members = ["scaffold", "hack"]')}\n[workspace.metadata.nx]\nfeatureUnification = "workspace-build"\n`,
        },
      });
      expect(fromTable.projects.tools.targets["hakari-check"]).toBeUndefined();
      expect(JSON.stringify(fromTable.projects.scaffold.targets.test.inputs)).not.toContain(
        "hakari.toml",
      );
    },
    HARNESS_TIMEOUT,
  );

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

describe("settings that take effect later, as the plugin places them", () => {
  let workspace: FixtureWorkspace | undefined;
  let savedEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnvironment = process.env;
  });

  afterEach(() => {
    process.env = savedEnvironment;
    workspace?.remove();
    workspace = undefined;
  });

  /** The projects that one entry's createNodes creates for `fixture`, by the name the plugin gives them. */
  async function projects(
    fixture: FixtureName,
    options: object,
    files: FileChanges,
  ): Promise<Record<string, CargoProject>> {
    workspace = FixtureWorkspace.create(fixture, files);
    process.env = workspace.cargo.environment(testEnvironment());
    const entry = { ...plugin };
    const context: CreateNodesContext = { workspaceRoot: workspace.root, nxJsonConfiguration: {} };
    await entry.createNodes[1](manifestsIn(workspace.root), options, context);
    const graph = registrationOf(entry).graphForDependencies(workspace.root);
    return Object.fromEntries((graph?.projects ?? []).map((project) => [project.name, project]));
  }

  it(
    "read an empty artifacts list as none",
    async () => {
      const found = await projects(
        "subfolder-workspace",
        {},
        {
          "rust/crates/model/Cargo.toml": appendTo("[package.metadata.nx]\nartifacts = []"),
        },
      );

      expect(found.model.settings.artifacts).toEqual([]);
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
  /** The issue's configuration: the plugin's name, and an entry for rust/. */
  const nameAndRust = entries("plain", rustEntry);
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

  /** How many times `text` occurs in `output`. */
  const occurrences = (output: string, text: string) => output.split(text).length - 1;

  describe.each<[string, Record<string, string>]>([
    ["with plugin isolation", { NX_ISOLATE_PLUGINS: "true", NX_DAEMON: "false" }],
    ["without plugin isolation", { NX_ISOLATE_PLUGINS: "false", NX_DAEMON: "false" }],
    ["through the Nx daemon", { NX_DAEMON: "true" }],
  ])("%s", (_mode, env) => {
    it(
      "fail where two entries receive manifests of one workspace, naming the workspace, both entries and the remedy, once for each entry",
      async () => {
        const workspace = FixtureWorkspace.create("shared-executables", { "nx.json": nameAndRust });
        try {
          const { status, output } = await workspace.nx(["show", "projects"], env);
          const text = withoutColours(output);

          expect(status).toBe(1);
          // Nx indents each line of an entry's error.
          const [first, second] = issueRefusal.split("\n");
          expect(text).toContain(`${first}\n    ${second}`);
          // Each entry fails with it, and Nx prints the error of each.
          expect(occurrences(text, first)).toBe(2);
          expect(occurrences(text, second)).toBe(2);
        } finally {
          if (env.NX_DAEMON === "true") {
            await workspace.nx(["daemon", "--stop"], env);
          }
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    it(
      "create every project once, as one entry does, where an exclude leaves the workspace to one entry",
      async () => {
        const workspace = FixtureWorkspace.create("shared-executables", {
          "nx.json": entries({ exclude: ["rust/**"] }, rustEntry),
        });
        const single = FixtureWorkspace.create("shared-executables");
        try {
          const graph = await workspace.graph(env);
          const projects = Object.keys(graph.projects).sort();
          expect(projects).toEqual(["alpha", "beta", "gamma", "rust", "tools"]);
          // Nx joins the lists that two entries give one project, so a
          // doubled list shows where both created it.
          expect(graph.projects.rust.targets?.lockfile.metadata?.technologies).toEqual(["cargo"]);
          expect(graph.projects.alpha.metadata?.cargo.warnings).toHaveLength(1);
          expect(graph.projects).toEqual((await single.graph(env)).projects);
        } finally {
          if (env.NX_DAEMON === "true") {
            await workspace.nx(["daemon", "--stop"], env);
            await single.nx(["daemon", "--stop"], env);
          }
          workspace.remove();
          single.remove();
        }
      },
      HARNESS_TIMEOUT,
    );
  });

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
      "an exclude that leaves out one member only",
      entries({ exclude: ["rust/crates/alpha/**"] }, rustEntry),
      [
        rustRefusal(
          "plugins[0] and plugins[1]",
          `plugins[0] receives rust/Cargo.toml and 2 more of its manifests, ${everyRustManifest(1)}`,
        ),
      ],
    ],
    [
      "an exclude that matches no manifest",
      entries({ exclude: ["rust/**/*.rs"] }, rustEntry),
      [issueRefusal],
    ],
    [
      "two identical entries, for each workspace",
      entries({}, {}),
      [
        issueRefusal,
        "nx-rust: the entries plugins[0] and plugins[1] of @convesoft/nx-rust in nx.json both receive manifests of the Cargo workspace in tools/ (plugins[0] receives tools/Cargo.toml, plugins[1] receives tools/Cargo.toml)",
      ],
    ],
    [
      "three entries",
      entries("plain", rustEntry, { include: ["rust/crates/alpha/**"] }),
      [
        rustRefusal(
          "plugins[0], plugins[1] and plugins[2]",
          `${everyRustManifest(0)}, ${everyRustManifest(1)}, plugins[2] receives rust/crates/alpha/Cargo.toml`,
          "all",
        ),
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

  // Nx globs an include without "**", "!", "(" or ")" natively before it
  // matches the patterns in JavaScript, and the
  // native glob does not know a POSIX class such as [[:upper:]].
  describe.each<[string, Record<string, string>]>([
    ["with plugin isolation", { NX_ISOLATE_PLUGINS: "true" }],
    ["without plugin isolation", { NX_ISOLATE_PLUGINS: "false" }],
  ])("where an entry's include is narrow, %s", (_mode, env) => {
    it(
      "pass for entries that Nx's native glob keeps apart, though the patterns alone would match one manifest for both",
      async () => {
        const graph = await loadFixtureGraph("shared-executables", {
          files: {
            "nx.json": entries(rustEntry, {
              include: ["rust/[[:upper:]]argo.toml", "tools/Cargo.toml"],
            }),
          },
          env,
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
      "fail for entries that both receive manifests of one workspace through it",
      async () => {
        const message = await graphError(
          "shared-executables",
          {
            "nx.json": entries(rustEntry, {
              include: ["rust/crates/*/Cargo.toml", "tools/Cargo.toml"],
            }),
          },
          env,
        );

        expect(message).toContain(
          rustRefusal(
            "plugins[0] and plugins[1]",
            `${everyRustManifest(0)}, plugins[1] receives rust/crates/alpha/Cargo.toml and 2 more of its manifests`,
          ).split("\n")[0],
        );
      },
      HARNESS_TIMEOUT,
    );
  });

  it(
    "fail for a workspace at the repository root, naming it so",
    async () => {
      const message = await graphError("two-workspaces", {
        "nx.json": entries("plain", { include: ["crates/**"] }),
      });

      expect(message).toContain(
        'nx-rust: the entries plugins[0] and plugins[1] of @convesoft/nx-rust in nx.json both receive manifests of the Cargo workspace in the repository root (plugins[0] receives Cargo.toml and 2 more of its manifests, plugins[1] receives crates/app/Cargo.toml and 1 more of its manifests), so that each would create projects of that workspace with its own options, which Nx would merge.\nA Cargo workspace belongs to one entry of the plugin. Give all but one of these entries an "exclude" that leaves out its manifests, Cargo.toml and those of its members, or narrow their "include", so that one entry receives all its manifests.',
      );
      expect(message).not.toContain("tools/");
    },
    HARNESS_TIMEOUT,
  );

  it.each<[string, object]>([
    [
      "an exclude of the root manifest and every member",
      { exclude: ["rust/Cargo.toml", "rust/crates/**"] },
    ],
    ["an include of every file but rust/", { include: ["**", "!rust/**"] }],
    ["an include that starts with a negation, from every file", { include: ["!rust/**"] }],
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

  describe("where the plugin cannot tell which manifests an entry receives", () => {
    let workspace: FixtureWorkspace | undefined;
    let savedEnvironment: NodeJS.ProcessEnv;

    beforeEach(() => {
      savedEnvironment = process.env;
    });

    afterEach(() => {
      process.env = savedEnvironment;
      workspace?.remove();
      workspace = undefined;
    });

    /** Runs the plugin's createNodes in this process for `handed`, with the entries of `plugins`. */
    async function createNodes(handed: string[], plugins: unknown[]): Promise<void> {
      workspace = FixtureWorkspace.create("shared-executables");
      process.env = workspace.cargo.environment(testEnvironment());
      const context: CreateNodesContext = {
        workspaceRoot: workspace.root,
        nxJsonConfiguration: { plugins: plugins as never },
      };
      await { ...plugin }.createNodes[1](handed, undefined, context);
    }

    it(
      "fail where an entry's exclude cannot be applied, naming the entry",
      async () => {
        // Nx itself fails on such an entry before it calls the plugin.
        const loading = createNodes(
          ["rust/Cargo.toml", "tools/Cargo.toml"],
          [pluginSourceEntry, { plugin: pluginSourceEntry, exclude: "rust/**" }],
        );

        await expect(loading).rejects.toThrow(
          "nx-rust could not tell whether entries of @convesoft/nx-rust in nx.json receive manifests of one Cargo workspace, which it refuses, because it could not work out as Nx does which Cargo.toml files Nx hands plugins[1] (",
        );
        await expect(loading).rejects.toThrow(
          'Give the "include" and "exclude" of each entry as lists of glob patterns, such as ["rust/**"].',
        );
      },
      HARNESS_TIMEOUT,
    );

    it(
      "fail where no entry gets exactly the manifests that Nx handed this one, naming one that differs",
      async () => {
        const loading = createNodes(
          ["rust/Cargo.toml"],
          [
            { plugin: pluginSourceEntry, include: ["tools/**"] },
            { plugin: pluginSourceEntry, include: ["tools/**"], options: {} },
          ],
        );

        await expect(loading).rejects.toThrow(
          "because working out the Cargo.toml files of each of them as Nx does gives none of them exactly the 1 that Nx handed this entry: it was handed rust/Cargo.toml, which Nx would not hand plugins[0].",
        );
      },
      HARNESS_TIMEOUT,
    );
  });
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
          expect({ task, ...result }).toEqual({ task, status: 0, output: expect.any(String) });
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
    "start a run that the crate's table makes continuous, and a dependent once readyWhen holds",
    async () => {
      const workspace = FixtureWorkspace.create("crate-shapes", {
        // The binary leaves a file in the folder cargo runs it in, the
        // workspace root, and then serves until Nx stops it.
        "rust/crates/cli/src/main.rs": [
          "fn main() {",
          '    std::fs::write("cli-started", "").unwrap();',
          "    std::thread::sleep(std::time::Duration::from_secs(600));",
          '    std::fs::write("cli-exited", "").unwrap();',
          "}",
          "",
        ].join("\n"),
        "rust/crates/cli/Cargo.toml": appendTo(
          '[package.metadata.nx.targets.run]\ncontinuous = true\nreadyWhen = { command = "test -f rust/cli-started" }',
        ),
        "web/project.json": JSON.stringify({
          name: "web",
          targets: {
            after: {
              command:
                "test -f rust/cli-started && test ! -f rust/cli-exited && echo the binary was running",
              dependsOn: [{ projects: ["cli"], target: "run", waitFor: "ready" }],
            },
          },
        }),
      });
      try {
        const result = await run(workspace, ["run", "web:after"]);

        expect(result.status).toBe(0);
        expect(result.output).toContain("the binary was running");
        expect(taskCalls(workspace)).toEqual([
          { cwd: "rust", args: ["run", "-p", packageSpec(workspace.root, "rust", "cli")] },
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
        expect(hello.status).toBe(0);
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

        expect(result.status).toBe(0);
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

describe("the parts of Nx that graph creation uses", () => {
  let root: string;

  beforeEach(() => {
    // An installed Nx whose parts are functions that return something else.
    root = mkdtempSync(join(tmpdir(), "nx-rust-internals-"));
    const nx = join(root, "node_modules", "nx");
    mkdirSync(join(nx, "src"), { recursive: true });
    writeFileSync(join(nx, "package.json"), '{ "name": "nx" }\n');
    writeFileSync(
      join(nx, "src", "devkit-internals.js"),
      [
        "exports.mergeTargetConfigurations = () => undefined;",
        'exports.findMatchingConfigFiles = () => "Cargo.toml";',
        "",
      ].join("\n"),
    );
    mkdirSync(join(nx, "src", "project-graph", "utils"), { recursive: true });
    writeFileSync(
      join(nx, "src", "project-graph", "utils", "retrieve-workspace-files.js"),
      "exports.retrieveProjectConfigurationPaths = async () => [1];\n",
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("fail graph creation with a message that names a part whose result has another shape", async () => {
    const nx = nxGraphInternals(root);
    const unsupported = (part: string, lacking: string) =>
      `nx-rust cannot create the project graph with the installed Nx: the result of ${part} from nx/src/devkit-internals is ${lacking}.`;

    expect(() =>
      nx.mergeTargetConfigurations({}, undefined, undefined, undefined, undefined, false),
    ).toThrow(unsupported("mergeTargetConfigurations", "no target configuration"));
    expect(() => nx.findMatchingConfigFiles(["Cargo.toml"], undefined, undefined)).toThrow(
      unsupported("findMatchingConfigFiles", "no list of file paths"),
    );
    await expect(nx.pluginFiles(root, "**/Cargo.toml", undefined, undefined)).rejects.toThrow(
      "nx-rust cannot create the project graph with the installed Nx: the result of retrieveProjectConfigurationPaths from nx/src/project-graph/utils/retrieve-workspace-files is no list of file paths.",
    );
  });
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

/** The manifests below `root`, relative to it, outside `node_modules` and `target`. */
function manifestsIn(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      return ["node_modules", "target", ".nx"].includes(entry.name) ? [] : manifestsIn(root, path);
    }
    return entry.name === "Cargo.toml" ? [path] : [];
  });
}
