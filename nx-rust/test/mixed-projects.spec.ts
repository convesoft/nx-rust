import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyFileChanges,
  FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  hakariSetup,
  lockfileCalls,
  pathWith,
  pluginEntry,
  runNx,
  StubHakari,
  taskCalls,
  withoutColours,
} from "./harness";

// Checks mixed projects and cache keys for a lockfile
// task that a file in the workspace's folder replaces, with a real cargo and
// Nx 24's own graph, task graph and hasher. In mixed-folders, the crate
// napi-addon in libs/rust/crates/addon has a package.json that names it
// @mixed/napi-addon and depends on engine, which its project.json names
// rust-engine; the workspace project in libs/rust is libs-rust.

const addon = "@mixed/napi-addon";

/**
 * The crate's folder enrolled in the package manager's workspaces instead of
 * read through a project.json, and a JS package web that depends on the
 * crate's package and whose cached build declares ^build.
 */
const consumer: FileChanges = {
  "package.json": JSON.stringify({ name: "mixed-root", private: true }),
  "pnpm-workspace.yaml": "packages:\n  - libs/rust/crates/addon\n  - apps/*\n",
  "libs/rust/crates/addon/project.json": null,
  "apps/web/src/index.ts": "export const web = 1;\n",
  "apps/web/package.json": JSON.stringify({
    name: "web",
    private: true,
    dependencies: { [addon]: "workspace:*" },
    nx: {
      targets: { build: { command: "echo web", dependsOn: ["^build"], cache: true } },
    },
  }),
};

/** Scripts in the crate's package.json, as the napi-rs template has them. */
function addonPackage(extra: Record<string, unknown>): FileChanges {
  return {
    "libs/rust/crates/addon/package.json": (json) =>
      JSON.stringify({
        ...JSON.parse(json!),
        scripts: { build: "echo napi-build", test: "echo ava", artifacts: "echo artifacts" },
        ...extra,
      }),
  };
}

/** The tasks of the task graph that `nx <args> --graph=<file>` writes, without running one. */
async function graphTasks(workspace: FixtureWorkspace, args: string[]): Promise<string[]> {
  // Outside the repository, so that Nx does not see it.
  const file = join(workspace.root, "..", "task-graph.json");
  const { status, output } = await workspace.nx([...args, `--graph=${file}`]);
  // Without the paths, whose temporary folder names nx-rust, nothing of the plugin's.
  const said = withoutColours(output).split(join(workspace.root, "..")).join("");
  expect({ status, said }).toEqual({ status: 0, said: expect.not.stringContaining("nx-rust") });
  return Object.keys(JSON.parse(readFileSync(file, "utf8")).tasks.tasks).sort();
}

function withWorkspace(
  files: FileChanges[],
  test: (workspace: FixtureWorkspace) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const workspace = FixtureWorkspace.create("mixed-folders", ...files);
    try {
      await test(workspace);
    } finally {
      workspace.remove();
    }
  };
}

// @mara verifies REQ-MIXED-PROJECTS
describe("a crate that is also a JS package", () => {
  it(
    "give a JS consumer an edge to it, and its ^build only the crate's cargo build",
    withWorkspace([consumer], async (workspace) => {
      const graph = await workspace.graph();
      expect(graph.projects[addon].targets!.build.executor).toBe(
        "@convesoft/nx-rust:cargo-outputs",
      );
      expect(graph.dependencies).toContainEqual(
        expect.objectContaining({ source: "web", target: addon }),
      );
      expect(await graphTasks(workspace, ["run", "web:build"])).toEqual([
        `${addon}:build`,
        "libs-rust:lockfile",
        "web:build",
      ]);

      const before = (await workspace.hashTasks(["web:build"]))["web:build"].value;
      applyFileChanges(workspace.root, {
        "libs/rust/crates/engine/src/lib.rs": (source) => `${source}\npub fn changed() {}\n`,
      });
      const after = (await workspace.hashTasks(["web:build"]))["web:build"].value;
      expect(after).not.toBe(before);
    }),
    HARNESS_TIMEOUT,
  );

  it(
    "let the crate's scripts replace build and test, with their own dependsOn",
    withWorkspace([consumer, addonPackage({})], async (workspace) => {
      const targets = (await workspace.graph()).projects[addon].targets!;
      expect(targets.build.executor).toBe("nx:run-script");
      expect(targets.test.executor).toBe("nx:run-script");
      expect(targets.check.executor).toBe("@convesoft/nx-rust:cargo");
      expect(await graphTasks(workspace, ["run", "web:build"])).toEqual([
        `${addon}:build`,
        "web:build",
      ]);

      // A target default gives the script ^build, while the empty entries
      // keyed by the plugin's executors keep it from the crates' own builds.
      applyFileChanges(workspace.root, {
        "nx.json": (json) =>
          JSON.stringify({
            ...JSON.parse(json!),
            targetDefaults: {
              "@convesoft/nx-rust:cargo": {},
              "@convesoft/nx-rust:cargo-outputs": {},
              "@convesoft/nx-rust:lockfile": {},
              build: { dependsOn: ["^build"] },
            },
          }),
      });
      expect(await graphTasks(workspace, ["run", "web:build"])).toEqual([
        `${addon}:build`,
        "libs-rust:lockfile",
        "rust-engine:build",
        "web:build",
      ]);
    }),
    HARNESS_TIMEOUT,
  );

  it(
    "keep the cargo targets that nx.includedScripts leaves out",
    withWorkspace(
      [consumer, addonPackage({ nx: { includedScripts: ["artifacts"] } })],
      async (workspace) => {
        const targets = (await workspace.graph()).projects[addon].targets!;
        expect(targets.build.executor).toBe("@convesoft/nx-rust:cargo-outputs");
        expect(targets.test.executor).toBe("@convesoft/nx-rust:cargo");
        expect(targets.artifacts.executor).toBe("nx:run-script");
      },
    ),
    HARNESS_TIMEOUT,
  );
});

// @mara verifies REQ-MIXED-PROJECTS
// @mara verifies REQ-EXTERNAL-DEPS
// @mara verifies ADR-LOCKFILE-TASK
// @mara verifies REQ-STABLE-FEATURES
describe.each(["lockfile", "hakari-check"])("the workspace's %s task", (target) => {
  let stub: StubHakari;

  beforeAll(() => {
    stub = new StubHakari();
  });

  afterAll(() => stub.remove());

  it.each(["nx:run-script", "nx:run-commands"])(
    "rejects a replacement by %s before running or restoring a crate task",
    async (executor) => {
      const rootPackage = { name: "libs-rust", private: true };
      const workspace = FixtureWorkspace.create("mixed-folders", {
        ...(target === "hakari-check" ? hakariSetup("libs/rust") : {}),
        "libs/rust/package.json": JSON.stringify(rootPackage),
      });
      const check = () =>
        runNx(workspace, ["run", `${addon}:check`], { PATH: pathWith(stub.folder) });
      try {
        const first = await check();
        expect(first.status).toBe(0);
        const hit = await check();
        expect(hit.output).toContain("Nx read the output from the cache");

        // Nx keeps the inferred metadata on a script. A project target can copy it too.
        const { metadata } = (await workspace.graph()).projects["libs-rust"].targets![target];
        const command = "echo replacement";
        applyFileChanges(
          workspace.root,
          executor === "nx:run-script"
            ? {
                "libs/rust/package.json": JSON.stringify({
                  ...rootPackage,
                  scripts: { [target]: command },
                }),
              }
            : {
                "libs/rust/project.json": JSON.stringify({
                  targets: { [target]: { command, metadata } },
                }),
              },
        );
        workspace.cargo.clear();
        const run = await check();
        expect(run.status).toBe(1);
        expect(run.output).toContain(`libs-rust:${target}`);
        expect(run.output).toContain(executor);
        expect(run.output).toContain("@convesoft/nx-rust:lockfile");
        expect(run.output).toContain(`targetNames.${target}`);
        expect(run.output).not.toContain("echo replacement");
        expect(run.output).not.toContain("Nx read the output from the cache");
        expect(lockfileCalls(workspace)).toEqual([]);
        expect(taskCalls(workspace)).toEqual([]);

        const renamed = `cargo-${target}`;
        applyFileChanges(workspace.root, {
          "nx.json": JSON.stringify({
            plugins: [{ plugin: pluginEntry(), options: { targetNames: { [target]: renamed } } }],
          }),
        });
        const targets = (await workspace.graph()).projects["libs-rust"].targets!;
        expect(targets[target].executor).toBe(executor);
        expect(targets[renamed].executor).toBe("@convesoft/nx-rust:lockfile");
        const fixed = await check();
        expect(fixed.status).toBe(0);
        expect(fixed.output).toContain(`nx run libs-rust:${renamed}`);
        expect(fixed.output).not.toContain("echo replacement");
        expect(lockfileCalls(workspace)).toHaveLength(1);
        const hakari = taskCalls(workspace).filter((call) => call.args[0] === "hakari");
        expect(hakari.map((call) => call.args.join(" "))).toEqual(
          target === "hakari-check"
            ? ["hakari generate --diff", "hakari manage-deps --dry-run"]
            : [],
        );
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
