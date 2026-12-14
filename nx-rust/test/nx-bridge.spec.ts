import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCreateTaskGraph,
  loadDevkitInternals,
  loadGetPlugins,
  loadHashPlanInspector,
  loadNxNative,
  loadPackageJsonPlugin,
  loadProjectJsonPlugin,
  loadProjectNodesManager,
  loadReadCachedProjectGraph,
  loadRetrieveWorkspaceFiles,
  loadTaskEnv,
  loadTaskHasher,
  loadWorkspaceContext,
  NxBridgeError,
  readNxPackageVersion,
  resolveFromRepository,
} from "../src/compatibility/nx-bridge";
import { installedNx } from "../src/compatibility/nx-version";
import { nxTaskFileParts, NxTaskFilesError } from "../src/executors/nx-task-files";
import { taskEnvironments } from "../src/executors/task-dotenv";
import { nxTaskConfiguration, TaskEnvironmentError } from "../src/executors/task-env";
import { pluginPackage } from "./harness/compiled-plugin";
import { expectStatus } from "./harness/task-runs";

/** Writes a minimal `nx` package under `<base>/node_modules/nx` with the given files. */
function writeFakeNx(
  base: string,
  version: string,
  files: Record<string, string> = {},
  exportsField: Record<string, string> = {
    "./package.json": "./package.json",
    "./src/*": "./dist/src/*.js",
  },
): string {
  const nxDir = join(base, "node_modules", "nx");
  mkdirSync(nxDir, { recursive: true });
  writeFileSync(
    join(nxDir, "package.json"),
    `${JSON.stringify({ name: "nx", version, exports: exportsField }, null, 2)}\n`,
  );
  for (const [rel, content] of Object.entries(files)) {
    const file = join(nxDir, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  return nxDir;
}

describe("resolveFromRepository", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-bridge-resolve-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("prefers .nx/installation/node_modules/nx over root node_modules/nx", () => {
    const installBase = join(root, ".nx", "installation");
    const installNx = writeFakeNx(installBase, "24.1.0", {
      "dist/src/native.js": "exports.matchGlobPaths = () => [true];\n",
    });
    writeFakeNx(root, "24.0.0", {
      "dist/src/native.js": "exports.matchGlobPaths = () => [false];\n",
    });

    expect(realpathSync(resolveFromRepository("nx/package.json", root))).toBe(
      realpathSync(join(installNx, "package.json")),
    );
    expect(realpathSync(resolveFromRepository("nx/src/native", root))).toBe(
      realpathSync(join(installNx, "dist", "src", "native.js")),
    );
    expect(readNxPackageVersion(root)).toBe("24.1.0");
    expect(installedNx(root)).toEqual({ version: "24.1.0", major: 24 });
  });

  it("falls back to the plugin's own nx when the repository has none installed", () => {
    const pluginNxPackage = realpathSync(resolveFromRepository("nx/package.json"));

    expect(realpathSync(resolveFromRepository("nx/package.json", root))).toBe(pluginNxPackage);
    expect(realpathSync(resolveFromRepository("nx/src/devkit-internals", root))).toBe(
      realpathSync(resolveFromRepository("nx/src/devkit-internals")),
    );
  });

  /**
   * Runs `resolveFromRepository` in a real Node.js process against the compiled
   * bridge, so Node's actual `exports` and `paths` enforcement is exercised
   * without Jest's VM resolver fallback.
   */
  function resolveInNode(
    specifier: string,
    workspaceRoot?: string,
  ): { resolved?: string; code?: string; message?: string } {
    const bridge = join(pluginPackage(), "src", "compatibility", "nx-bridge.js");
    const run = spawnSync(
      process.execPath,
      [
        "-e",
        [
          "const { resolveFromRepository } = require(process.argv[1]);",
          "try {",
          "  const resolved = resolveFromRepository(process.argv[2], process.argv[3] || undefined);",
          "  console.log(JSON.stringify({ resolved }));",
          "} catch (error) {",
          "  console.log(JSON.stringify({ code: error.code, message: error.message }));",
          "}",
        ].join("\n"),
        bridge,
        specifier,
        workspaceRoot ?? "",
      ],
      { encoding: "utf8" },
    );
    expectStatus(run, 0);
    return JSON.parse(run.stdout.trim());
  }

  it("does not fall back to the plugin's nx when the repository's nx lacks a private subpath", () => {
    const installBase = join(root, ".nx", "installation");
    writeFakeNx(installBase, "24.9.0", {});

    const result = resolveInNode("nx/src/hasher/hash-plan-inspector", root);
    expect(result.resolved).toBeUndefined();
    expect(result.code).toBe("MODULE_NOT_FOUND");
    expect(result.message).toContain(join(installBase, "node_modules", "nx"));
  });
});

describe("bridge shape checks for missing or changed internal exports", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nx-rust-bridge-shapes-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reports missing or non-function exports across every private module loader", () => {
    writeFakeNx(root, "24.9.0", {
      "dist/src/devkit-internals.js":
        'exports.LoadedNxPlugin = () => {};\nexports.mergeTargetConfigurations = "nope";\nexports.ProcessDependenciesError = 123;\n',
      "dist/src/project-graph/plugins/get-plugins.js": "exports.getPluginsSeparated = null;\n",
      "dist/src/project-graph/utils/retrieve-workspace-files.js":
        "exports.retrieveWorkspaceFiles = 42;\n",
      "dist/src/project-graph/utils/project-configuration/project-nodes-manager.js":
        "exports.mergeProjectConfigurationIntoRootMap = {};\n",
      "dist/src/plugins/package-json.js": 'exports.createNodes = ["**/package.json", null];\n',
      "dist/src/plugins/project-json/build-nodes/project-json.js":
        "exports.ProjectJsonProjectsPlugin = {};\n",
      "dist/src/utils/workspace-context.js": "exports.globWithWorkspaceContextSync = false;\n",
      "dist/src/native.js": "exports.matchGlobPaths = [];\n",
      "dist/src/hasher/hash-plan-inspector.js": "exports.HashPlanInspector = {};\n",
      "dist/src/hasher/task-hasher.js":
        "exports.getInputs = () => {};\nexports.getNamedInputs = () => {};\nexports.expandSingleProjectInputs = () => {};\n",
      "dist/src/tasks-runner/task-env.js": "exports.getEnvFilesForTask = () => {};\n",
      "dist/src/tasks-runner/create-task-graph.js": "exports.ProcessTasks = class {};\n",
      "dist/src/project-graph/project-graph.js": "exports.readCachedProjectGraph = null;\n",
    });

    const expectBridgeExportError = (
      fn: () => unknown,
      module: string,
      exportName: string,
      expected: "function" | "constructor" | "createNodes",
    ) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NxBridgeError);
      expect((caught as NxBridgeError).failure).toEqual({
        kind: "export",
        module,
        exportName,
        expected,
      });
    };

    expectBridgeExportError(
      () => loadDevkitInternals(root, ["LoadedNxPlugin"]),
      "nx/src/devkit-internals",
      "LoadedNxPlugin",
      "constructor",
    );
    expectBridgeExportError(
      () => loadDevkitInternals(root, ["mergeTargetConfigurations"]),
      "nx/src/devkit-internals",
      "mergeTargetConfigurations",
      "function",
    );
    // Optional non-function exports are omitted rather than throwing.
    expect(loadDevkitInternals(root, [], { optional: ["ProcessDependenciesError"] })).toEqual({});

    expectBridgeExportError(
      () => loadGetPlugins(root),
      "nx/src/project-graph/plugins/get-plugins",
      "getPluginsSeparated",
      "function",
    );
    expectBridgeExportError(
      () => loadRetrieveWorkspaceFiles(root, ["retrieveWorkspaceFiles"]),
      "nx/src/project-graph/utils/retrieve-workspace-files",
      "retrieveWorkspaceFiles",
      "function",
    );
    expectBridgeExportError(
      () => loadProjectNodesManager(root),
      "nx/src/project-graph/utils/project-configuration/project-nodes-manager",
      "mergeProjectConfigurationIntoRootMap",
      "function",
    );
    expectBridgeExportError(
      () => loadPackageJsonPlugin(root),
      "nx/src/plugins/package-json",
      "createNodes",
      "createNodes",
    );
    expectBridgeExportError(
      () => loadProjectJsonPlugin(root),
      "nx/src/plugins/project-json/build-nodes/project-json",
      "createNodes",
      "createNodes",
    );
    expectBridgeExportError(
      () => loadWorkspaceContext(root, ["globWithWorkspaceContextSync"]),
      "nx/src/utils/workspace-context",
      "globWithWorkspaceContextSync",
      "function",
    );
    expectBridgeExportError(
      () => loadWorkspaceContext(root, ["resetWorkspaceContext"]),
      "nx/src/utils/workspace-context",
      "resetWorkspaceContext",
      "function",
    );
    expectBridgeExportError(
      () => loadNxNative(root),
      "nx/src/native",
      "matchGlobPaths",
      "function",
    );
    expectBridgeExportError(
      () => loadHashPlanInspector(root),
      "nx/src/hasher/hash-plan-inspector",
      "HashPlanInspector",
      "function",
    );
    expectBridgeExportError(
      () => loadTaskHasher(root),
      "nx/src/hasher/task-hasher",
      "expandNamedInput",
      "function",
    );
    expectBridgeExportError(
      () => loadTaskEnv(root, ["getEnvFilesForTask", "getEnvVariablesForTask"]),
      "nx/src/tasks-runner/task-env",
      "getEnvVariablesForTask",
      "function",
    );
    expectBridgeExportError(
      () => loadCreateTaskGraph(root),
      "nx/src/tasks-runner/create-task-graph",
      "ProcessTasks.resolveConfiguration",
      "function",
    );
    expectBridgeExportError(
      () => loadReadCachedProjectGraph(root),
      "nx/src/project-graph/project-graph",
      "readCachedProjectGraph",
      "function",
    );

    // Caller error wrapping stays unchanged.
    expect(() => nxTaskFileParts(root)).toThrow(NxTaskFilesError);
    expect(() => nxTaskFileParts(root)).toThrow(
      "the installed Nx lacks HashPlanInspector in nx/src/hasher/hash-plan-inspector",
    );
    const context = {
      root,
      projectGraph: { nodes: {}, dependencies: {} },
      cwd: root,
      isVerbose: false,
      nxJsonConfiguration: {},
      projectsConfigurations: { version: 2, projects: {} },
    };
    expect(() => taskEnvironments(context)).toThrow(TaskEnvironmentError);
    expect(() => taskEnvironments(context)).toThrow(
      "the installed Nx lacks getEnvVariablesForTask in nx/src/tasks-runner/task-env",
    );
    expect(() =>
      nxTaskConfiguration(root, { nodes: {}, dependencies: {} }, "a", "b", undefined),
    ).toThrow(
      "the installed Nx lacks ProcessTasks.resolveConfiguration in nx/src/tasks-runner/create-task-graph",
    );
  });
});
