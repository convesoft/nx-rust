import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CargoCall,
  type Env,
  expectStatus,
  type FileChanges,
  HARNESS_TIMEOUT,
  inFixture,
  lockfileCalls,
  packageSpec,
  pluginWorkers,
  runNx,
  taskCalls,
  withoutColours,
  withTargetDefaults,
  workspaceArgs,
} from "./harness";

// A pluginVersion
// that the plugin did not set fails graph creation where Nx merges it over
// an inferred target, and the task where only the run gives it, before cargo
// runs. Real graph creation and task runs in fixture workspaces, with the
// plugin loaded from its source, which puts its version into pluginVersion
// because Nx has no node for its package there.

const cargoExecutor = "@convesoft/nx-rust:cargo";
const pluginVersion: string = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf8"),
).version;

const reason =
  "Only nx-rust sets this option: it carries the plugin's version into the cache key, and another value would take its place, so that Nx could restore results of another version of the plugin.";

const options = { options: { pluginVersion: "0.0.0" } };

/** Graph creation in `subfolder-workspace`, with the variables `env`. */
function graphCreation(env: Env = {}) {
  /** Graph creation with `files`; returns its exit status and output. */
  async function showProjects(
    ...files: FileChanges[]
  ): Promise<{ status: number | null; output: string }> {
    let result = { status: null as number | null, output: "" };
    await inFixture("subfolder-workspace", Object.assign({}, ...files), async (workspace) => {
      const { status, output } = await workspace.nx(["show", "projects"], env);
      result = { status, output: withoutColours(output) };
    });
    return result;
  }

  /** Graph creation fails; returns the plugin's message. */
  async function failed(...files: FileChanges[]): Promise<string> {
    const { status, output } = await showProjects(...files);
    expectStatus({ status, output }, 1);
    expect(output).toContain("threw an error while creating dependencies");
    return output;
  }

  return { showProjects, failed };
}

graphCreation();

/**
 * Graph creation with the plugin in a worker, as in Nx's default mode, for
 * one case of each origin: the check in createDependencies reads what
 * createNodes recorded.
 */
const inPluginWorkers = graphCreation(pluginWorkers);

describe("a pluginVersion that the plugin did not set fails graph creation", () => {
  it(
    "from a project.json, naming the file, and from a targetDefaults entry beside it",
    async () => {
      const output = await inPluginWorkers.failed(
        { "nx.json": withTargetDefaults({ test: options }) },
        {
          "rust/crates/api/project.json": JSON.stringify({
            targets: { test: { options: { pluginVersion: "1.0.0" } }, build: options },
          }),
        },
      );

      expect(output).toContain(
        [
          `The file rust/crates/api/project.json sets the option "pluginVersion" on targets that nx-rust infers. ${reason} Remove it there. It reaches:`,
          '  - api (rust/crates/api/Cargo.toml): "build" and "test"',
        ].join("\n"),
      );
      // The project.json's value wins for api:test, and the entry reaches the other crates.
      expect(output).toContain(
        [
          `The targetDefaults entry "test" in nx.json sets the option "pluginVersion" on targets that nx-rust infers. ${reason} Remove it there. It reaches:`,
          '  - codegen (rust/crates/codegen/Cargo.toml): "test"',
          '  - model (rust/crates/model/Cargo.toml): "test"',
          '  - testkit (rust/crates/testkit/Cargo.toml): "test"',
        ].join("\n"),
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "and so does a junitFolder, also in a configuration",
    async () => {
      const output = await inPluginWorkers.failed({
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx]\ntestRunner = "nextest"\n`,
        "rust/crates/api/project.json": JSON.stringify({
          targets: { test: { configurations: { "all-features": { junitFolder: "mine" } } } },
        }),
      });
      expect(output).toContain(
        'The file rust/crates/api/project.json sets the option "junitFolder" on targets that nx-rust infers. Only nx-rust sets this option: it names the folder',
      );
      expect(output).toContain(
        '  - api (rust/crates/api/Cargo.toml): "test" (configuration "all-features")',
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "from another plugin, with the command that shows where it comes from",
    async () => {
      const output = await inPluginWorkers.failed({
        "other.cjs": `exports.name = "other";
exports.createNodes = [
  "**/Cargo.toml",
  async (files) =>
    files
      .filter((file) => file === "rust/crates/api/Cargo.toml")
      .map((file) => [file, { projects: { "rust/crates/api": { targets: { check: ${JSON.stringify({ executor: cargoExecutor, ...options })} } } } }]),
];
`,
        "nx.json": (nxJson) => {
          const config = JSON.parse(nxJson ?? "{}");
          return JSON.stringify({ ...config, plugins: [...config.plugins, "./other.cjs"] });
        },
      });

      expect(output).toContain(
        [
          `These targets that nx-rust infers have the option "pluginVersion", and nx-rust cannot tell which configuration sets it, such as another plugin listed in nx.json. ${reason} For each, run the command given, look under "sourceMap" for the file and entry, and remove it there:`,
          '  - "check" of api (rust/crates/api/Cargo.toml): `nx show target api:check --json`',
        ].join("\n"),
      );
    },
    HARNESS_TIMEOUT,
  );
});

describe("a pluginVersion that only the run gives", () => {
  it(
    "fails the task before cargo runs, and the plugin's own value or the words after -- for run do not",
    () =>
      // With the plugin in a worker, as in Nx's default mode.
      inFixture("crate-shapes", undefined, async (workspace) => {
        const failedRun = await runNx(
          workspace,
          ["run", "core-lib:check", "--pluginVersion=0.0.0", "--skip-nx-cache"],
          pluginWorkers,
        );
        expectStatus(failedRun, 1);
        expect(failedRun.output).toContain(
          'core-lib:check: this run gives the option "pluginVersion" the value "0.0.0", but only @convesoft/nx-rust sets that option, to carry its version into the cache key. The value comes from the command line, such as --pluginVersion, or from a task that forwards its options to this one: leave it out. The task does not run, so that Nx stores no result for it.',
        );
        expect(taskCalls(workspace)).toEqual([]);

        // A task of a batch alike.
        const inBatch = await runNx(
          workspace,
          ["run", "core-lib:check", "--pluginVersion=0.0.0", "--skip-nx-cache", "--batch"],
          pluginWorkers,
        );
        expectStatus(inBatch, 1);
        expect(inBatch.output).toContain(
          'core-lib:check: this run gives the option "pluginVersion" the value "0.0.0", but only @convesoft/nx-rust sets that option',
        );
        expect(taskCalls(workspace)).toEqual([]);

        // The lockfile task, which has an executor of its own, alike.
        workspace.cargo.clear();
        const lockfileRun = await runNx(
          workspace,
          ["run", "rust:lockfile", "--pluginVersion=0.0.0"],
          pluginWorkers,
        );
        expectStatus(lockfileRun, 1);
        expect(lockfileRun.output).toContain(
          'rust:lockfile: this run gives the option "pluginVersion" the value "0.0.0", but only @convesoft/nx-rust sets that option',
        );
        expect(lockfileCalls(workspace)).toEqual([]);

        const ownValue = await runNx(
          workspace,
          ["run", "core-lib:check", `--pluginVersion=${pluginVersion}`, "--skip-nx-cache"],
          pluginWorkers,
        );
        expectStatus(ownValue, 0);
        expect(taskCalls(workspace)).toEqual<CargoCall[]>([
          { cwd: "rust", args: workspaceArgs("check") },
        ]);

        workspace.cargo.clear();
        const forwarded = await runNx(
          workspace,
          ["run", "cli:run", "--skip-nx-cache", "--", "--pluginVersion=0.0.0"],
          pluginWorkers,
        );
        expectStatus(forwarded, 0);
        expect(taskCalls(workspace)).toEqual<CargoCall[]>([
          {
            cwd: "rust",
            args: [
              "run",
              "-p",
              packageSpec(workspace.root, "rust", "cli"),
              "--",
              "--pluginVersion=0.0.0",
            ],
          },
        ]);
      }),
    HARNESS_TIMEOUT,
  );
});
