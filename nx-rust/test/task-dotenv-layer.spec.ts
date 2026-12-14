import type { ProjectGraph, Task } from "@nx/devkit";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readTaskDotenv } from "../src/executors/dotenv-check";
import { taskDotenvLayer, taskEnvironments } from "../src/executors/task-dotenv";
import { shieldValue } from "../src/executors/task-env";

// Compare the batch's checked layer with the installed Nx loader.
const taskEnv = require("nx/src/tasks-runner/task-env") as {
  getEnvFilesForTask(task: Task, graph: ProjectGraph): unknown;
  getTaskSpecificEnv(task: Task, graph: ProjectGraph): NodeJS.ProcessEnv;
};
const workspaceRootModule = require("nx/src/utils/workspace-root") as {
  workspaceRoot: string;
  setWorkspaceRoot(root: string): void;
};
const originalRoot = workspaceRootModule.workspaceRoot;

// `test` of `a` belongs to a target group whose other target is an
// atomized one, so that Nx reads the files of that target, `test-ci`, and of
// its non-atomized target `e2e` instead of those of `test`
// (`getOwnerTargetForTask` in `tasks-runner/task-env.js`).
const graph = {
  nodes: {
    a: {
      name: "a",
      type: "lib",
      data: {
        root: "crates/a",
        targets: { test: {}, "test-ci": { metadata: { nonAtomizedTarget: "e2e" } } },
        metadata: { targetGroups: { checks: ["test", "test-ci"] } },
      },
    },
  },
  dependencies: {},
} as unknown as ProjectGraph;

const files: Record<string, string> = {
  ".env": "ROOT_SAME=r\nROOT_DIFF=r\nROOT_ONLY=r\n",
  ".env.local": "LOCAL=l\n",
  ".env.e2e.ci": "C=ci-${ROOT_DIFF}\n",
  ".env.e2e": "E=e2e\n",
  "crates/a/.env": "P=project-${ROOT_DIFF}\nROOT_ONLY=project\n",
  "crates/a/.env.test-ci": "T=${P}-test\nFORCE_COLOR=${CMD}z\n",
  "crates/a/.env.test": "NOT_READ=1\n",
};

const taskOf = (configuration: string | undefined): Task =>
  ({
    id: configuration === undefined ? "a:test" : `a:test:${configuration}`,
    target: { project: "a", target: "test", configuration },
    projectRoot: "crates/a",
    overrides: {},
    outputs: [],
    parallelism: true,
    cache: true,
  }) as Task;

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "nx-rust-task-dotenv-layer-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  // Where Nx's getTaskSpecificEnv reads the dotenv files.
  workspaceRootModule.setWorkspaceRoot(root);
});

afterAll(() => {
  workspaceRootModule.setWorkspaceRoot(originalRoot);
  rmSync(root, { recursive: true, force: true });
});

// Runs `body` with `env` as the process's environment, as a batch process
// that Nx started with it, and gives the environment back afterwards.
function inProcess<T>(env: NodeJS.ProcessEnv, body: () => T): T {
  const own = process.env;
  process.env = env;
  try {
    return body();
  } finally {
    process.env = own;
  }
}

// Nx keeps getTaskSpecificEnv's result by task id, so each call gets an id
// of its own.
let calls = 0;
function nxLayer(task: Task, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  calls += 1;
  return inProcess({ ...env }, () => ({
    ...taskEnv.getTaskSpecificEnv({ ...task, id: `${task.id}#${calls}` }, graph),
  }));
}

const command = (load: string | undefined): NodeJS.ProcessEnv => ({
  // Values that the nx process loaded from the root .env, one changed by
  // the command.
  ROOT_SAME: "r",
  ROOT_DIFF: "shell",
  ROOT_ONLY: "r",
  LOCAL: "l",
  CMD: "x${CMD}",
  FORCE_COLOR: "1",
  ...(load === undefined ? {} : { NX_LOAD_DOT_ENV_FILES: load }),
});

describe.each([["true"], ["false"], [undefined]])("with NX_LOAD_DOT_ENV_FILES=%s", (load) => {
  it.each([[undefined], ["ci"]])(
    "gives the layer of Nx's getTaskSpecificEnv for configuration %s",
    (configuration) => {
      const task = taskOf(configuration);
      const env = command(load);
      const result = taskDotenvLayer(readTaskDotenv(task, graph, root), env, "batch");
      if ("failure" in result) throw new Error(result.failure);
      const layer = result.env;
      // As Nx builds it in a process where the shielded variable has the
      // shield's value.
      expect(layer).toEqual(nxLayer(task, { ...env, FORCE_COLOR: shieldValue }));
      // The command's environment is unchanged.
      expect(env).toEqual(command(load));
      const names = ["P", "T", "E", "C", "ROOT_DIFF", "ROOT_ONLY", "ROOT_SAME", "LOCAL"];
      const seen = Object.fromEntries(names.map((name) => [name, layer[name]]));
      expect({ ...seen, NOT_READ: layer.NOT_READ, FORCE_COLOR: layer.FORCE_COLOR }).toEqual(
        load === "true"
          ? {
              P: "project-shell",
              T: "project-shell-test",
              E: "e2e",
              C: configuration === undefined ? undefined : "ci-shell",
              ROOT_DIFF: "shell",
              ROOT_ONLY: "project",
              // The root files are the task's last files, which load them back.
              ROOT_SAME: "r",
              LOCAL: "l",
              NOT_READ: undefined,
              FORCE_COLOR: shieldValue,
            }
          : {
              // Only the root values are removed.
              P: undefined,
              T: undefined,
              E: undefined,
              C: undefined,
              ROOT_DIFF: "shell",
              ROOT_ONLY: undefined,
              ROOT_SAME: undefined,
              LOCAL: undefined,
              NOT_READ: undefined,
              FORCE_COLOR: shieldValue,
            },
      );
    },
  );
});

// @mara verifies REQ-BATCHING
it("expands the definitions it checked and keeps their original values and paths", () => {
  const path = "crates/a/.env.test-ci";
  const dotenv = readTaskDotenv(taskOf("ci"), graph, root);
  writeFileSync(join(root, path), "T=changed\n");
  try {
    const layer = taskDotenvLayer(dotenv, command("true"), "batch");
    expect(layer).toMatchObject({ env: { T: "project-shell-test" } });
    expect(dotenv.raw.T).toBe("${P}-test");
    expect(dotenv.origin.get("T")).toBe(path);
  } finally {
    writeFileSync(join(root, path), files[path]);
  }
});

it("builds every task's environment without changing the batch process's", () => {
  const batchProcess: NodeJS.ProcessEnv = {
    ...command("true"),
    NX_WORKSPACE_ROOT: root,
    NX_FORKED_TASK_EXECUTOR: "true",
    NX_CLI_SET: "true",
  };
  const writes: string[] = [];
  const guarded = new Proxy(
    { ...batchProcess },
    {
      set(_target, name) {
        writes.push(`set ${String(name)}`);
        return true;
      },
      defineProperty(_target, name) {
        writes.push(`define ${String(name)}`);
        return true;
      },
      deleteProperty(_target, name) {
        writes.push(`delete ${String(name)}`);
        return true;
      },
    },
  );
  const envOf = taskEnvironments({
    root,
    projectGraph: graph,
    cwd: root,
    isVerbose: false,
    nxJsonConfiguration: {},
    projectsConfigurations: { version: 2, projects: {} },
  });
  const result = inProcess(guarded, () => envOf(taskOf("ci")));
  if ("failure" in result) throw new Error(result.failure);
  const { env } = result;
  expect(writes).toEqual([]);
  expect({ ...guarded }).toEqual(batchProcess);
  expect(env).toMatchObject({ P: "project-shell", T: "project-shell-test", C: "ci-shell" });
  // The shield's value reaches no variable that cargo gets.
  expect(Object.values(env)).not.toContain(shieldValue);
  expect(env.FORCE_COLOR).toBeUndefined();
});

// The plugin repeats Nx's file order, load switch, population before
// expansion and value comparison on unload. Pin the installed wrappers
// so a change outside the cases above also prompts a review.
