import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectStatus,
  type FixtureWorkspace,
  HARNESS_TIMEOUT,
  inFixture,
  pluginPackage,
  pluginPackageName,
  pluginWorkers,
  pnpmLockfile,
  runNx,
  taskCalls,
} from "./harness";

const alias = "rust-alias";
const version: string = require("../package.json").version;
const nxVersion: string = require("nx/package.json").version;

// Use the links to the real Nx and the compiled plugin that the fixture created.
// Give nxw.js a matching installation so it never needs to run npm.
function install(workspace: FixtureWorkspace, config: object): void {
  const root = workspace.root;
  const installation = join(root, ".nx", "installation");
  const modules = join(installation, "node_modules");
  mkdirSync(modules, { recursive: true });
  for (const name of ["nx", "@convesoft"]) {
    renameSync(join(root, "node_modules", name), join(modules, name));
  }
  symlinkSync(pluginPackage(), join(modules, alias), "dir");
  copyFileSync(
    require.resolve("nx/src/command-line/init/implementation/dot-nx/nxw"),
    join(root, ".nx", "nxw.js"),
  );
  const plugins = { [pluginPackageName]: version, [alias]: `npm:${pluginPackageName}@${version}` };
  writeFileSync(
    join(installation, "package.json"),
    JSON.stringify({ devDependencies: { nx: nxVersion, ...plugins } }),
  );
  writeFileSync(
    join(root, "nx.json"),
    JSON.stringify({ installation: { version: nxVersion, plugins }, plugins: [alias], ...config }),
  );
}

function setVersion(folder: string, version: string | undefined): void {
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ ...require("../package.json"), version }),
  );
}

describe.each([
  ["in a worker", pluginWorkers],
  ["in one process", { NX_ISOLATE_PLUGINS: "false" }],
] as const)("Nx installation %s", (_, env) => {
  // @mara verifies REQ-COMPATIBILITY
  // @mara verifies REQ-INFERRED-PROJECTS
  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "infers a crate through the wrapper and reuses its build",
    async () => {
      await inFixture("standalone-crate", undefined, async (workspace) => {
        install(workspace, {
          targetDefaults: {
            "fmt-check": [
              { filter: { plugin: pluginPackageName }, dependsOn: ["...", "^fmt-check"] },
            ],
          },
        });
        const shown = await runNx(workspace, ["show", "project", "xtask", "--json"], env);
        expectStatus(shown, 0);
        const project = JSON.parse(shown.output);
        expect(project.targets["fmt-check"].dependsOn ?? []).not.toContain("^fmt-check");
        expect(project.namedInputs?.["nx-rust-warnings"]).toBeUndefined();
        expect(project).toMatchObject({
          root: "tools/xtask",
          targets: { build: { cache: true, options: { pluginVersion: version } } },
        });
        const build = () => runNx(workspace, ["run", "xtask:build"], env);
        expectStatus(await build(), 0);
        expect(taskCalls(workspace).some((call) => call.args[0] === "build")).toBe(true);
        workspace.cargo.clear();
        const again = await build();
        expectStatus(again, 0);
        expect(again.output).toMatch(
          /\[(local cache|existing outputs match the cache, left as is)\]/,
        );
        expect(taskCalls(workspace)).toEqual([]);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-COMPATIBILITY
  // @mara verifies REQ-INPUT-FILES
  it(
    "invalidates a build when only the executor or graph plugin changes",
    async () => {
      await inFixture("standalone-crate", undefined, async (workspace) => {
        install(workspace, { plugins: [pluginPackageName] });
        const graph = join(workspace.root, ".nx/installation/node_modules", pluginPackageName);
        const executor = join(workspace.root, "node_modules", pluginPackageName);
        unlinkSync(graph);
        cpSync(pluginPackage(), graph, { recursive: true });
        cpSync(pluginPackage(), executor, { recursive: true });
        setVersion(graph, "9.9.9");
        setVersion(executor, "8.8.8");
        const binary = join(workspace.root, "tools/xtask/target/debug/xtask");
        const build = async () => {
          workspace.cargo.clear();
          const result = await runNx(workspace, ["run", "xtask:build"], env);
          expectStatus(result, 0);
          const ran = taskCalls(workspace).some((call) => call.args[0] === "build");
          const hash = (await workspace.hashTasks(["xtask:build"], { env }))["xtask:build"].value;
          expect(existsSync(binary)).toBe(true);
          unlinkSync(binary);
          return { hash, ran };
        };

        const before = await build();
        expect(before.ran).toBe(true);
        expect(await build()).toEqual({ hash: before.hash, ran: false });

        setVersion(executor, "8.8.9");
        const updated = await build();
        expect(updated.hash).not.toBe(before.hash);
        expect(updated.ran).toBe(true);

        setVersion(graph, "9.9.10");
        const changed = await build();
        expect(changed.hash).not.toBe(updated.hash);
        expect(changed.ran).toBe(true);

        setVersion(executor, undefined);
        const { projects } = await workspace.graph(env);
        expect(projects.xtask.targets?.build.cache).toBe(false);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-MULTI-WORKSPACE
  it.each(["installation", "root"])(
    "rejects overlapping entries through an alias in the %s",
    async (location) => {
      await inFixture("standalone-crate", undefined, async (workspace) => {
        const rootAlias = join(workspace.root, "node_modules", alias);
        const config = { plugins: [pluginPackageName, { plugin: alias, include: ["tools/**"] }] };
        if (location === "installation") {
          install(workspace, config);
          writeFileSync(rootAlias + ".js", "module.exports = {};");
        } else {
          symlinkSync(pluginPackage(), rootAlias, "dir");
          writeFileSync(join(workspace.root, "nx.json"), JSON.stringify(config));
        }
        const result = await runNx(workspace, ["show", "projects"], env);
        expect(result.output).toContain(
          "plugins[0] and plugins[1] of @convesoft/nx-rust in nx.json both receive manifests of the Cargo workspace in tools/xtask/",
        );
        expectStatus(result, 1);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "reports a default filtered to the alias",
    async () => {
      await inFixture("standalone-crate", undefined, async (workspace) => {
        install(workspace, {
          targetDefaults: { fmt: [{ filter: { plugin: alias }, cache: true }] },
        });
        const result = await runNx(workspace, ["show", "projects"], env);
        expect(result.output).toContain(
          'The targetDefaults entry "fmt" in nx.json (its element 0) changes targets that nx-rust infers',
        );
        expectStatus(result, 1);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-TARGET-DEFAULT-GUARD
  it(
    "hashes the warning only for the entry named in the filter",
    async () => {
      await inFixture("standalone-crate", undefined, async (workspace) => {
        install(workspace, {
          plugins: [
            { plugin: pluginPackageName, include: ["rust/**"] },
            { plugin: alias, include: ["tools/**"] },
          ],
          targetDefaults: {
            "fmt-check": [{ filter: { plugin: alias }, dependsOn: ["...", "^fmt-check"] }],
          },
        });
        const { projects } = await workspace.graph(env);
        expect(projects.xtask.targets?.["fmt-check"].dependsOn).toContain("^fmt-check");
        expect(projects.api.namedInputs?.["nx-rust-warnings"]).toBeUndefined();
        expect(projects.xtask.namedInputs?.["nx-rust-warnings"]).toBeDefined();
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-INPUT-FILES
  it(
    "keeps the root npm dependency when a path loads the root copy despite another installation",
    async () => {
      await inFixture(
        "standalone-crate",
        {
          "package.json": JSON.stringify({
            name: "repo",
            private: true,
            devDependencies: { [pluginPackageName]: version },
          }),
          "pnpm-lock.yaml": pnpmLockfile(version),
          "node_modules/.modules.yaml": "{}\n",
        },
        async (workspace) => {
          const installed = join(
            workspace.root,
            ".nx",
            "installation",
            "node_modules",
            pluginPackageName,
          );
          cpSync(pluginPackage(), installed, { recursive: true });
          const { projects } = await workspace.graph(env);
          expect(projects.xtask.targets?.build.inputs).toContainEqual({
            externalDependencies: [pluginPackageName],
          });
          const key = async () =>
            (await workspace.hashTasks(["xtask:build"], { env }))["xtask:build"].value;
          const before = await key();
          setVersion(installed, "9.9.9");
          expect(await key()).toBe(before);
          writeFileSync(
            join(workspace.root, "pnpm-lock.yaml"),
            pnpmLockfile(version, { tslib: `sha512-${"9".repeat(86)}==` }),
          );
          expect(await key()).not.toBe(before);
        },
      );
    },
    HARNESS_TIMEOUT,
  );
});
