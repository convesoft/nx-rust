"use strict";

// Run by workspace.ts in a fixture workspace, which is the current folder:
//
//   node inspect-workspace.cjs <request.json> <result.json>
//
// The request is { "command": "graph" },
// { "command": "hash", "tasks": ["project:target[:configuration]"], "overrides": {} },
// { "command": "files", "tasks": [...] }, { "command": "runtime", "tasks": [...] }
// or { "command": "glob", "globs": [...] }.
// The result is { "ok": true, "graph": ... }, { "ok": true, "hashes": { [task]: { value, details } } },
// { "ok": true, "files": { [task]: [path] } }, { "ok": true, "runtime": { [task]: [command] } },
// { "ok": true, "globbed": [path] }
// or { "ok": false, "error": "...", "errors": ["..."] }. Only "glob" creates
// no project graph.
//
// Graph and hashes come from the functions that `nx graph` and `nx run` call,
// so a hash is the one a real run of the task would compute. These are
// internal modules of Nx: check them when Nx changes major version.

const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

async function handleRequest(request) {
  try {
    if (request.command === "glob") {
      // The files of the workspace that Nx's own glob, the engine of its
      // filesets, finds, whatever project holds them.
      const { globWithWorkspaceContextSync } = require("nx/src/utils/workspace-context");
      return {
        ok: true,
        globbed: globWithWorkspaceContextSync(process.cwd(), request.globs),
      };
    }
    // As the nx command line does: it loads the root dotenv files when it
    // starts, and `nx run` lets each task load its own dotenv files, which
    // its key's runtime inputs then see, unless the environment says not to.
    require("nx/src/utils/dotenv").loadRootEnvFiles(process.cwd());
    if (process.env.NX_LOAD_DOT_ENV_FILES !== "false") {
      process.env.NX_LOAD_DOT_ENV_FILES = "true";
    }
    const { createProjectGraphAsync } = require("nx/src/project-graph/project-graph");
    const graph = await createProjectGraphAsync({ exitOnError: false });
    return request.command === "hash"
      ? { ok: true, hashes: await hashTasks(graph, request.tasks, request.overrides ?? {}) }
      : request.command === "files"
        ? { ok: true, files: await taskFiles(graph, request.tasks) }
        : request.command === "runtime"
          ? { ok: true, runtime: await taskRuntime(graph, request.tasks) }
          : { ok: true, graph };
  } catch (error) {
    return { ok: false, error: describeError(error), errors: ownErrors(error) };
  }
}

async function main() {
  const [requestFile, resultFile] = process.argv.slice(2);
  let result;
  try {
    const request = JSON.parse(readFileSync(requestFile, "utf8"));
    result = await handleRequest(request);
  } catch (error) {
    result = { ok: false, error: describeError(error), errors: ownErrors(error) };
  }
  writeFileSync(resultFile, JSON.stringify(result));
}

// Persistent worker mode (--worker): reuses one Node/Nx process across
// non-daemon, non-isolated inspect requests so each graph/hash call skips
// ~140 ms of Node + Nx module loading while resetting all per-workspace
// Nx singletons before each request.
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
      if (!(key in env)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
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
      if (key.startsWith(jsPluginPrefix)) {
        delete require.cache[key];
      }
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
        if (typeof callback === "function") {
          callback();
        }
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
        result = { ok: false, error: describeError(error), errors: ownErrors(error) };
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
    // The task graph that `nx run project:target` builds: the task and the
    // tasks it depends on.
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
      if (!(tid in merged.tasks)) {
        merged.tasks[tid] = t;
      }
    }
    for (const [tid, deps] of Object.entries(taskGraph.dependencies)) {
      if (!(tid in merged.dependencies)) {
        merged.dependencies[tid] = deps;
      }
    }
    if (taskGraph.continuousDependencies) {
      for (const [tid, deps] of Object.entries(taskGraph.continuousDependencies)) {
        if (!(tid in merged.continuousDependencies)) {
          merged.continuousDependencies[tid] = deps;
        }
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

  // As in `nx run`: first hash every task whose hash needs no other task's
  // outputs in one batch, then hash the remaining tasks together in parallel.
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

// The files of each task's key, as Nx's HashPlanInspector lists them for
// the build input check.
async function taskFiles(projectGraph, taskIds) {
  const { readNxJson } = require("nx/src/config/nx-json");
  const { HashPlanInspector } = require("nx/src/hasher/hash-plan-inspector");
  const inspector = new HashPlanInspector(projectGraph, process.cwd(), readNxJson());
  await inspector.init();
  const files = {};
  for (const id of taskIds) {
    const [project, target, configuration] = id.split(":");
    const inputs = inspector.inspectTaskInputs({ project, target, configuration }, {}, {}, true);
    files[id] = inputs[id].files;
  }
  return files;
}

// The commands of each task's runtime inputs, as Nx's HashPlanInspector
// lists them for the record of a baseline's context.
async function taskRuntime(projectGraph, taskIds) {
  const { readNxJson } = require("nx/src/config/nx-json");
  const { HashPlanInspector } = require("nx/src/hasher/hash-plan-inspector");
  const inspector = new HashPlanInspector(projectGraph, process.cwd(), readNxJson());
  await inspector.init();
  const runtime = {};
  for (const id of taskIds) {
    const [project, target, configuration] = id.split(":");
    const inputs = inspector.inspectTaskInputs({ project, target, configuration }, {}, {}, true);
    runtime[id] = inputs[id].runtime;
  }
  return runtime;
}

// Nx reports a failed graph as an error that holds the plugins' errors, each
// possibly with the file it concerns. Collect every message, so that a test
// can look for what a plugin said.
function describeError(error) {
  const messages = [];
  const seen = new Set();
  const visit = (value) => {
    if (value === null || value === undefined || seen.has(value)) {
      return;
    }
    if (typeof value === "string") {
      messages.push(value);
      return;
    }
    if (typeof value !== "object") {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value.message === "string") {
      messages.push(value.message);
    }
    if (typeof value.getErrors === "function") {
      value.getErrors().forEach(visit);
    }
    if (Array.isArray(value.errors)) {
      value.errors.forEach(visit);
    }
    visit(value.cause);
  };
  visit(error);
  return [...new Set(messages)].join("\n");
}

// The message of each error in what Nx reports that wraps no other error:
// the errors that a plugin or Nx raised, without Nx's headings around them.
function ownErrors(error) {
  const messages = [];
  const seen = new Set();
  const visit = (value) => {
    if (value === null || typeof value !== "object" || seen.has(value)) {
      return;
    }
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
    if (inner.length === 0) {
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      return;
    }
    inner.forEach(visit);
  };
  visit(error);
  return [...new Set(messages)];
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
