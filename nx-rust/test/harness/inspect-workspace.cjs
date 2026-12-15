"use strict";

// Run by workspace.ts in a fixture workspace (one-shot or `--worker` persistent IPC mode).
// Uses Nx internal modules (`nx/src/...`): recheck when upgrading Nx major versions.

const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

async function handleRequest(request) {
  try {
    if (request.command === "glob") {
      const { globWithWorkspaceContextSync } = require("nx/src/utils/workspace-context");
      return {
        ok: true,
        globbed: globWithWorkspaceContextSync(process.cwd(), request.globs),
      };
    }
    // Mirror the `nx` CLI: load root dotenv files and enable per-task dotenv loading unless disabled.
    require("nx/src/utils/dotenv").loadRootEnvFiles(process.cwd());
    if (process.env.NX_LOAD_DOT_ENV_FILES !== "false") {
      process.env.NX_LOAD_DOT_ENV_FILES = "true";
    }
    const { createProjectGraphAsync } = require("nx/src/project-graph/project-graph");
    const graph = await createProjectGraphAsync({ exitOnError: false });
    if (request.command === "hash") {
      return { ok: true, hashes: await hashTasks(graph, request.tasks, request.overrides ?? {}) };
    }
    if (request.command === "files") {
      return { ok: true, files: await inspectTaskField(graph, request.tasks, "files") };
    }
    if (request.command === "runtime") {
      return { ok: true, runtime: await inspectTaskField(graph, request.tasks, "runtime") };
    }
    return { ok: true, graph };
  } catch (error) {
    return errorResult(error);
  }
}

async function main() {
  const [requestFile, resultFile] = process.argv.slice(2);
  let result;
  try {
    result = await handleRequest(JSON.parse(readFileSync(requestFile, "utf8")));
  } catch (error) {
    result = errorResult(error);
  }
  writeFileSync(resultFile, JSON.stringify(result));
}

// Persistent worker mode (--worker): reuses one Node/Nx process across eligible inspect
// requests to skip ~140 ms of Node + Nx startup, resetting per-workspace Nx singletons each time.
function runWorker() {
  const initialCwd = process.cwd();
  const workspaceRootMod = require("nx/src/utils/workspace-root");
  const cacheDirectoryMod = require("nx/src/utils/cache-directory");
  const nxDepsCache = require("nx/src/project-graph/nx-deps-cache");
  const workspaceContextMod = require("nx/src/utils/workspace-context");
  const getPluginsMod = require("nx/src/project-graph/plugins/get-plugins");
  const taskEnvModules = [
    "nx/src/tasks-runner/task-env",
    "nx/src/hasher/hash-task",
    "nx/src/hasher/task-hasher",
    "nx/src/hasher/create-task-hasher",
  ].map((specifier) => require.resolve(specifier));
  const jsPluginPrefix = join(
    require.resolve("nx/package.json"),
    "..",
    "dist",
    "src",
    "plugins",
    "js",
  );

  function replaceEnv(env) {
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  function resetWorkspaceState(cwd) {
    process.chdir(cwd);
    workspaceRootMod.setWorkspaceRoot(cwd);
    const workspaceData = cacheDirectoryMod.workspaceDataDirectoryForWorkspace(cwd);
    cacheDirectoryMod.workspaceDataDirectory = workspaceData;
    cacheDirectoryMod.cacheDir = cacheDirectoryMod.cacheDirectoryForWorkspace(cwd);
    nxDepsCache.nxProjectGraph = join(workspaceData, "project-graph.json");
    nxDepsCache.nxFileMap = join(workspaceData, "file-map.json");
    nxDepsCache.nxSourceMaps = join(workspaceData, "source-maps.json");
    workspaceContextMod.resetWorkspaceContext();
    getPluginsMod.cleanupPlugins();
    for (const mod of taskEnvModules) {
      delete require.cache[mod];
    }
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(jsPluginPrefix)) delete require.cache[key];
    }
  }

  let chain = Promise.resolve();
  process.on("message", (message) => {
    chain = chain.then(async () => {
      const chunks = [];
      const origStdout = process.stdout.write;
      const origStderr = process.stderr.write;
      const capture = (chunk, encoding, callback) => {
        if (typeof encoding === "function") {
          callback = encoding;
          encoding = undefined;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
        if (typeof callback === "function") callback();
        return true;
      };
      process.stdout.write = capture;
      process.stderr.write = capture;
      let result;
      try {
        replaceEnv(message.env);
        resetWorkspaceState(message.cwd);
        result = await handleRequest(message.request);
      } catch (error) {
        result = errorResult(error);
      } finally {
        process.stdout.write = origStdout;
        process.stderr.write = origStderr;
        try {
          process.chdir(initialCwd);
        } catch {
          // Ignore if initialCwd is gone on shutdown.
        }
      }
      if (process.connected) {
        process.send({ id: message.id, result, output: chunks.join("") });
      }
    });
  });
}

async function hashTasks(projectGraph, taskIds, overrides) {
  const { readNxJson } = require("nx/src/config/nx-json");
  const { createTaskGraph } = require("nx/src/tasks-runner/create-task-graph");
  const { createTaskHasher } = require("nx/src/hasher/create-task-hasher");
  const { hashTasksThatDoNotDependOnOutputsOfOtherTasks } = require("nx/src/hasher/hash-task");
  const { getTaskSpecificEnv } = require("nx/src/tasks-runner/task-env");

  const nxJson = readNxJson();
  const hasher = createTaskHasher(projectGraph, nxJson);
  const merged = { roots: [], tasks: {}, dependencies: {}, continuousDependencies: {} };
  const rootSet = new Set();
  const taskIdForRequested = new Map();

  for (const id of taskIds) {
    const [project, target, configuration] = id.split(":");
    const node = projectGraph.nodes[project];
    if (!node) {
      throw new Error(
        `There is no project "${project}". Projects: ${Object.keys(projectGraph.nodes).join(", ") || "none"}`,
      );
    }
    if (!node.data.targets?.[target]) {
      throw new Error(
        `Project "${project}" has no target "${target}". Targets: ${Object.keys(node.data.targets ?? {}).join(", ") || "none"}`,
      );
    }
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      [project],
      [target],
      configuration,
      overrides,
    );
    const task = Object.values(taskGraph.tasks).find(
      (t) =>
        t.target.project === project &&
        t.target.target === target &&
        (configuration === undefined || t.target.configuration === configuration),
    );
    for (const [tid, t] of Object.entries(taskGraph.tasks)) {
      if (!(tid in merged.tasks)) merged.tasks[tid] = t;
    }
    for (const [tid, deps] of Object.entries(taskGraph.dependencies)) {
      if (!(tid in merged.dependencies)) merged.dependencies[tid] = deps;
    }
    if (taskGraph.continuousDependencies) {
      for (const [tid, deps] of Object.entries(taskGraph.continuousDependencies)) {
        if (!(tid in merged.continuousDependencies)) merged.continuousDependencies[tid] = deps;
      }
    }
    for (const root of taskGraph.roots) {
      if (!rootSet.has(root)) {
        rootSet.add(root);
        merged.roots.push(root);
      }
    }
    taskIdForRequested.set(id, task.id);
  }

  await hashTasksThatDoNotDependOnOutputsOfOtherTasks(hasher, projectGraph, merged, nxJson, null);
  const remaining = Object.values(merged.tasks).filter((task) => !task.hash);
  if (remaining.length > 0) {
    const envs = Object.fromEntries(
      remaining.map((task) => [task.id, getTaskSpecificEnv(task, projectGraph)]),
    );
    const computed = await hasher.hashTasks(remaining, merged, envs, null);
    for (let i = 0; i < remaining.length; i++) {
      remaining[i].hash = computed[i].value;
      remaining[i].hashDetails = computed[i].details;
    }
  }

  const hashes = {};
  for (const id of taskIds) {
    const task = merged.tasks[taskIdForRequested.get(id)];
    hashes[id] = { value: task.hash, details: task.hashDetails };
  }
  return hashes;
}

async function inspectTaskField(projectGraph, taskIds, field) {
  const { readNxJson } = require("nx/src/config/nx-json");
  const { HashPlanInspector } = require("nx/src/hasher/hash-plan-inspector");
  const inspector = new HashPlanInspector(projectGraph, process.cwd(), readNxJson());
  await inspector.init();
  const result = {};
  for (const id of taskIds) {
    const [project, target, configuration] = id.split(":");
    const inputs = inspector.inspectTaskInputs({ project, target, configuration }, {}, {}, true);
    result[id] = inputs[id][field];
  }
  return result;
}

function collectErrorMessages(error, leafOnly) {
  const messages = [];
  const seen = new Set();
  const visit = (value) => {
    if (value === null || value === undefined || seen.has(value)) return;
    if (typeof value === "string") {
      if (!leafOnly) messages.push(value);
      return;
    }
    if (typeof value !== "object") return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const inner = [
      ...(typeof value.getErrors === "function" ? value.getErrors() : []),
      ...(Array.isArray(value.errors) ? value.errors : []),
      ...(value.cause === undefined || value.cause === null ? [] : [value.cause]),
    ];
    if ((!leafOnly || inner.length === 0) && typeof value.message === "string") {
      messages.push(value.message);
    }
    inner.forEach(visit);
  };
  visit(error);
  return [...new Set(messages)];
}

function errorResult(error) {
  return {
    ok: false,
    error: collectErrorMessages(error, false).join("\n"),
    errors: collectErrorMessages(error, true),
  };
}

if (process.argv[2] === "--worker") {
  runWorker();
} else {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
