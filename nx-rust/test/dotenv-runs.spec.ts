import { join } from "node:path";
import {
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  nxRelease,
  registryCalls,
  removeSharedRegistry,
  runNx,
  taskCalls,
  withPublishCopy,
} from "./harness";

const guarded = "B=x$B\nVALUE=${NX_FORKED_TASK_EXECUTOR:+$B z}\n";

// Nx's parent can expand the file. Stop a regression in the fork before
// dotenv-expand grows "$B z" without bound and kills the batch.
const guard = `
const fromNx = require("node:module").createRequire(require.resolve("nx/package.json"));
const dotenv = fromNx("dotenv-expand");
const expand = dotenv.expand;
dotenv.expand = (options) => {
  if (options.processEnv?.NX_FORKED_TASK_EXECUTOR && options.parsed?.B === "x$B") {
    throw new Error("expanded the guarded file in the fork");
  }
  return expand(options);
};
`;

const missingPart = `
if (process.env.NX_FORKED_TASK_EXECUTOR) {
  delete require("nx/src/tasks-runner/task-env").getEnvVariablesForTask;
}
`;

function preload(workspace: FixtureWorkspace) {
  return {
    NODE_OPTIONS: `--require="${join(workspace.root, "preload.cjs")}"`,
    B: undefined,
    VALUE: undefined,
  };
}

afterAll(removeSharedRegistry);

// @mara verifies REQ-BATCHING
it(
  "refuses guarded recursion before expansion in the batch and before Cargo in both modes",
  async () => {
    const file = "rust/crates/indep/.env.test";
    const workspace = FixtureWorkspace.create("batch-groups", {
      [file]: guarded,
      "preload.cjs": guard,
    });
    try {
      for (const mode of ["--batch=false", "--batch"]) {
        const result = await runNx(
          workspace,
          ["run", "indep:test", mode, "--skip-nx-cache"],
          preload(workspace),
        );
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          `indep:test: ${file} makes Nx look up NX_FORKED_TASK_EXECUTOR where it expands VALUE`,
        );
        expect(taskCalls(workspace)).toEqual([]);
      }
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-BASELINE
it(
  "refuses a coverage baseline before collection",
  async () => {
    const file = "rust/.env.coverage-baseline";
    const workspace = FixtureWorkspace.create("affected-tests", {
      [file]: guarded,
      "preload.cjs": guard,
    });
    try {
      const result = await runNx(workspace, ["run", "rust:coverage-baseline"], preload(workspace));
      expect(result.status).toBe(1);
      expect(result.output).toContain(
        `rust:coverage-baseline: ${file} makes Nx look up NX_FORKED_TASK_EXECUTOR where it expands VALUE`,
      );
      expect(taskCalls(workspace)).toEqual([]);
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it(
  "refuses guarded recursion in a publish dry run",
  async () => {
    const file = "rust/crates/base/.env.nx-release-publish";
    await withPublishCopy({ files: { [file]: guarded, "preload.cjs": guard } }, async (copy) => {
      const result = await nxRelease(
        copy,
        ["publish", "--dry-run", "--projects", "pub-base"],
        preload(copy.workspace),
      );
      expect(result.status).toBe(1);
      expect(result.output).toContain(
        `pub-base:nx-release-publish: ${file} makes Nx look up NX_FORKED_TASK_EXECUTOR where it expands VALUE`,
      );
      expect(registryCalls(copy)).toEqual([]);
      expect(copy.registry.allUploads()).toEqual([]);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-DIAGNOSTICS
it(
  "names the batch switch of the command that cannot rebuild a task environment",
  async () => {
    const files = { "preload.cjs": missingPart };
    const workspace = FixtureWorkspace.create("batch-groups", files);
    try {
      const result = await runNx(workspace, ["run", "indep:test", "--batch"], preload(workspace));
      expect(result.status).toBe(1);
      expect(result.output).toContain("Run the tasks with --batch=false");
      expect(result.output).not.toContain("NX_BATCH_MODE=false");
    } finally {
      workspace.remove();
    }
    await withPublishCopy({ files }, async (copy) => {
      const result = await nxRelease(
        copy,
        ["publish", "--dry-run", "--projects", "pub-base"],
        preload(copy.workspace),
      );
      expect(result.status).toBe(1);
      expect(result.output).toContain("Run the tasks with NX_BATCH_MODE=false");
      expect(result.output).not.toContain("--batch=false");
      expect(registryCalls(copy)).toEqual([]);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-BATCHING
it(
  "refuses an escaped reference introduced by a nested substitution before Cargo can cache a result",
  async () => {
    const file = "rust/crates/indep/.env.test";
    const workspace = FixtureWorkspace.create("batch-groups", {
      [file]: "K=\\$ $B\nV=${K} $A\nA=x$NX_FORKED_TASK_\nB=\\$AEXECUTOR\n",
    });
    try {
      for (const mode of ["--batch=false", "--batch"]) {
        const result = await runNx(workspace, ["run", "indep:test", mode], {
          A: undefined,
          B: undefined,
          K: undefined,
          V: undefined,
        });
        expect(result.status).toBe(1);
        expect(result.output).toContain(`indep:test: ${file} expands V`);
        expect(taskCalls(workspace)).toEqual([]);
      }
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);
