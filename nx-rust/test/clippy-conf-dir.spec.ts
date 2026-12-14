import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { clippyConfigurationCommand, configuredClippyFolders } from "../src/graph/clippy-input";
import {
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  linesWith,
  runNx,
  taskCalls,
  taskOutput,
} from "./harness";

// Cache keys for CLIPPY_CONF_DIR, with the real Nx hasher and a real cargo clippy:
// the key of lint follows the file that clippy takes in the folder that the
// variable names, which lies outside the repository (nxr-rpcfg4).

describe("CLIPPY_CONF_DIR", () => {
  /** A folder outside the repository, with an empty folder `inner` below it. */
  let conf: string;
  beforeEach(() => {
    conf = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-clippy-conf-")));
    mkdirSync(join(conf, "inner"));
  });
  afterEach(() => rmSync(conf, { recursive: true, force: true }));

  const write = (file: string, text: string) => writeFileSync(join(conf, file), text);
  const threshold = (value: number) => `too-many-arguments-threshold = ${value}\n`;
  const threeArguments = (source: string | undefined) =>
    `#![deny(clippy::too_many_arguments)]\n${source}\npub fn sum(a: u8, b: u8, c: u8) -> u8 {\n    a + b + c\n}\n`;

  const client = {
    "rust/crates/client/Cargo.toml":
      '[package]\nname = "client"\nversion = "0.1.0"\nedition = "2024"\n[dependencies]\napi = { path = "../api" }\n',
    "rust/crates/client/src/lib.rs": "pub use api::describe;\n",
  };

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it(
    "replays the ignored model configuration warning on direct and transitive lint hits",
    async () => {
      const file = "rust/crates/model/.clippy.toml";
      const warning = `Clippy takes its configuration from ${file}`;
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ...client,
        ".gitignore": `target/\n${file}\n`,
        "rust/crates/model/src/lib.rs": threeArguments,
        "rust/crates/testkit/Cargo.toml": (manifest) =>
          `${manifest}\n[dependencies]\nmodel = { path = "../model" }\n`,
        "rust/clippy.toml": threshold(5),
        [file]: threshold(5),
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      const tasks = ["api:lint", "client:lint"];
      const lint = () =>
        runNx(
          workspace,
          ["run-many", "-t", "lint", "-p", "api,client,codegen", "--parallel=1"],
          env,
        );
      try {
        const first = await lint();
        expectStatus(first, 0);
        const before = await workspace.hashTasks(tasks, { env });
        writeFileSync(join(workspace.root, file), threshold(2));
        const after = await workspace.hashTasks(tasks, { env });
        const calls = taskCalls(workspace).length;
        const hit = await lint();
        expectStatus(hit, 0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        for (const task of tasks) {
          expect(after[task].value).toBe(before[task].value);
          const fresh = await runNx(workspace, ["run", task, "--skip-nx-cache"], env);
          expectStatus(fresh, 1);
          expect(taskOutput(fresh.output, task)).toContain("too many arguments");
          expect(linesWith(taskOutput(fresh.output, task), warning)).toHaveLength(1);
        }
        const graph = await runNx(workspace, ["show", "projects"], env);
        expectStatus(graph, 0);
        expect(linesWith(graph.output, warning)).toHaveLength(1);
        for (const result of [first, hit]) {
          for (const task of tasks) {
            expect(linesWith(taskOutput(result.output, task), warning)).toHaveLength(1);
          }
          const unrelated = taskOutput(result.output, "codegen:lint");
          expect(unrelated).toContain("codegen:lint");
          expect(unrelated).not.toContain(warning);
        }
        const override = await runNx(workspace, ["run", "api:lint"], {
          CLIPPY_CONF_DIR: join(workspace.root, "rust"),
        });
        expectStatus(override, 0);
        expect(override.output).not.toContain(warning);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "keeps the warning in the workspace where Clippy checks the dependency",
    async () => {
      const file = "shared/crates/model/.clippy.toml";
      const workspace = FixtureWorkspace.create("cross-workspace-path", {
        ".gitignore": `target/\n${file}\n`,
        "shared/crates/model/src/lib.rs": threeArguments,
        [file]: threshold(2),
      });
      try {
        const result = await runNx(workspace, ["run", "server:lint"], {
          CLIPPY_CONF_DIR: undefined,
        });
        expectStatus(result, 0);
        expect(result.output).toContain(file);
        expect(taskOutput(result.output, "server:lint")).not.toContain(file);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "follows build dependencies but only the linted member's own dev dependencies",
    async () => {
      const build = "rust/crates/codegen/.clippy.toml";
      const dev = "rust/crates/testkit/.clippy.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ...client,
        ".nxignore": `${build}\n${dev}\n`,
        "rust/crates/model/Cargo.toml": (manifest) =>
          `${manifest}\n[build-dependencies]\ncodegen = { path = "../codegen" }\n`,
        [build]: threshold(5),
        [dev]: threshold(5),
      });
      const output = async (task: string, ...args: string[]) => {
        const result = await runNx(workspace, ["run", task, ...args], {
          CLIPPY_CONF_DIR: undefined,
        });
        expectStatus(result, 0);
        return taskOutput(result.output, task);
      };
      try {
        const api = await output("api:lint", "--batch=false");
        expect(api).toContain(build);
        expect(api).toContain(dev);
        for (const result of [
          await output("api:lint", "--allTargets=false"),
          await output("client:lint"),
        ]) {
          expect(result).toContain(build);
          expect(result).not.toContain(dev);
        }
        expect(await output("api:check")).not.toContain("Clippy takes its configuration");
        // Cargo ignores model's build dependency because model has no build script.
        expect(await output("model:lint")).not.toContain(build);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-INPUT-FILES
  it(
    "reruns cached lint after a change behind a visible Clippy link with the daemon running",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/api/src/lib.rs": threeArguments,
        "config/threshold.toml": threshold(5),
      });
      const env = { NX_DAEMON: "true", CLIPPY_CONF_DIR: undefined };
      const task = "api:lint";
      const lint = () => runNx(workspace, ["run", task], env);
      try {
        const file = join(workspace.root, "config/threshold.toml");
        symlinkSync(file, join(workspace.root, "rust/crates/api/.clippy.toml"));
        expectStatus(await lint(), 0);
        const calls = taskCalls(workspace).length;
        expectStatus(await lint(), 0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        expect(workspace.daemonLog()).not.toBe("");
        writeFileSync(file, threshold(2));
        const result = await lint();
        expectStatus(result, 1);
        expect(taskOutput(result.output, task)).toContain("too many arguments");
        expect(result.output).not.toContain("Clippy takes its configuration");
        const affected = await runNx(
          workspace,
          ["show", "projects", "--affected", "--files=config/threshold.toml"],
          env,
        );
        expectStatus(affected, 0);
        expect(affected.output.split("\n")).toContain("api");
      } finally {
        await workspace.nx(["daemon", "--stop"], env);
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each([
    { nested: true, daemon: true, change: "an edit in a nested project" },
    { nested: false, daemon: false, change: "a redirect inside the crate" },
  ])(
    "reruns lint for an ignored Clippy link after $change",
    async ({ nested, daemon }) => {
      const link = "rust/crates/api/.clippy.toml";
      const folder = nested ? "rust/crates/api/web" : "rust/crates/api";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ".gitignore": `target/\n${link}\n`,
        "rust/crates/api/src/lib.rs": threeArguments,
        ...(nested ? { [`${folder}/project.json`]: '{"name":"web"}' } : {}),
        [`${folder}/lenient.toml`]: threshold(5),
        [`${folder}/strict.toml`]: threshold(2),
      });
      const env = { CLIPPY_CONF_DIR: undefined, ...(daemon ? { NX_DAEMON: "true" } : {}) };
      const lint = () => runNx(workspace, ["run", "api:lint"], env);
      try {
        const path = join(workspace.root, link);
        const target = join(workspace.root, folder, "lenient.toml");
        symlinkSync(target, path);
        expectStatus(await lint(), 0);
        workspace.cargo.clear();
        expectStatus(await lint(), 0);
        expect(taskCalls(workspace)).toEqual([]);
        const affected = await runNx(
          workspace,
          ["show", "projects", "--affected", `--files=${folder}/lenient.toml`],
          env,
        );
        expectStatus(affected, 0);
        expect(affected.output.split("\n")).toContain("api");
        if (nested) {
          writeFileSync(target, threshold(2));
        } else {
          rmSync(path);
          symlinkSync(join(workspace.root, folder, "strict.toml"), path);
        }
        // Cargo can reuse its own previous lint after a link is redirected.
        rmSync(join(workspace.root, "rust/target"), { recursive: true, force: true });
        const result = await lint();
        expectStatus(result, 1);
        expect(result.output).toContain("too many arguments");
        expect(result.output).not.toContain("Clippy takes its configuration");
        expect(taskCalls(workspace).map((call) => call.args[0])).toContain("clippy");
      } finally {
        if (daemon) {
          await workspace.nx(["daemon", "--stop"], env);
        }
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each([
    { ignored: "link", target: "config/threshold.toml", warned: true, runLint: true },
    { ignored: "target", target: "config/threshold.toml", warned: false, runLint: false },
    { ignored: "link", target: "rust/crates/api/threshold.toml", warned: false, runLint: true },
    { ignored: "link", target: "rust/crates/model/threshold.toml", warned: false, runLint: false },
  ])(
    "matches the lint key with $ignored ignored and $target as the destination",
    async ({ ignored, target, warned, runLint }) => {
      const link = "rust/crates/api/.clippy.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ".gitignore": `target/\n${ignored === "link" ? link : target}\n`,
        "rust/crates/api/src/lib.rs": threeArguments,
        [target]: threshold(5),
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      const task = "api:lint";
      const key = async () => (await workspace.hashTasks([task], { env }))[task].value;
      try {
        const file = join(workspace.root, target);
        symlinkSync(file, join(workspace.root, link));
        const before = await key();
        writeFileSync(file, threshold(2));
        expect((await key()) === before).toBe(warned);
        let fullOutput: string;
        let lintTaskOutput: string | undefined;
        if (runLint) {
          const result = await runNx(workspace, ["run", task], env);
          expectStatus(result, 1);
          fullOutput = result.output;
          lintTaskOutput = taskOutput(result.output, task);
        } else {
          fullOutput = (await workspace.graphWithOutput(env)).output;
        }
        expect(fullOutput.includes("Clippy takes its configuration")).toBe(warned);
        expect(lintTaskOutput === undefined || lintTaskOutput.includes("too many arguments")).toBe(
          true,
        );
        expect(
          lintTaskOutput === undefined ||
            lintTaskOutput.includes(`Clippy takes its configuration from ${link}`) === warned,
        ).toBe(true);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it(
    "warns when .gitignore hides the nearer Clippy file and a hit restores a passing lint",
    async () => {
      const file = "rust/crates/api/.clippy.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ".gitignore": `target/\n${file}\n`,
        "rust/crates/api/src/lib.rs": threeArguments,
        "rust/clippy.toml": threshold(5),
        [file]: threshold(5),
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      const task = "api:lint";
      const warning = `nx-rust: Clippy takes its configuration from ${file} for`;
      const key = async () => (await workspace.hashTasks([task], { env }))[task].value;
      try {
        const first = await runNx(workspace, ["run", task], env);
        expectStatus(first, 0);
        const before = await key();
        writeFileSync(join(workspace.root, file), threshold(2));
        expect(await key()).toBe(before);
        const calls = taskCalls(workspace).length;
        const hit = await runNx(workspace, ["run", task], env);
        expectStatus(hit, 0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        const fresh = await runNx(workspace, ["run", task, "--skip-nx-cache"], env);
        expectStatus(fresh, 1);
        const output = taskOutput(fresh.output, task);
        expect(output).toContain("too many arguments");
        const graph = await runNx(workspace, ["show", "projects"], env);
        expectStatus(graph, 0);
        expect(graph.output).toContain(warning);
        expect(taskOutput(first.output, task)).toContain(warning);
        expect(taskOutput(hit.output, task)).toContain(warning);
        expect(output).toContain(warning);
        expect(output).toContain("Nx can restore a stale lint result");
        expect(output).toContain("nx reset");
        const override = await runNx(workspace, ["show", "projects"], {
          CLIPPY_CONF_DIR: join(workspace.root, "rust/crates/api"),
        });
        expectStatus(override, 0);
        expect(override.output).not.toContain(warning);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "warns when .nxignore hides the nearer Clippy file",
    async () => {
      const file = "rust/crates/api/.clippy.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ".nxignore": `target/\n${file}\n`,
        "rust/clippy.toml": threshold(5),
        [file]: threshold(5),
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      try {
        const { output } = await workspace.graphWithOutput(env);
        expect(output).toContain(`nx-rust: Clippy takes its configuration from ${file} for`);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "qualifies the ancestor warning when only the lint task sets CLIPPY_CONF_DIR",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/api/src/lib.rs": threeArguments,
        "rust/crates/api/.env.lint": `CLIPPY_CONF_DIR=${conf}\n`,
      });
      try {
        const file = join(dirname(workspace.root), "clippy.toml");
        writeFileSync(file, threshold(2));
        write("clippy.toml", threshold(5));
        const lint = await runNx(workspace, ["run", "api:lint"], { CLIPPY_CONF_DIR: undefined });
        expectStatus(lint, 0);
        const output = taskOutput(lint.output, "api:lint");
        expect(output).toContain(`Clippy takes its configuration from ${file}`);
        expect(output).toContain("unless the task sets CLIPPY_CONF_DIR");
        write("clippy.toml", threshold(2));
        const changed = await runNx(workspace, ["run", "api:lint"], { CLIPPY_CONF_DIR: undefined });
        expectStatus(changed, 1);
        expect(changed.output).toContain("too many arguments");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "warns about the ancestor file Clippy reads past a symlink loop",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/api/src/lib.rs": threeArguments,
      });
      try {
        const file = join(dirname(workspace.root), "clippy.toml");
        writeFileSync(file, threshold(2));
        symlinkSync("clippy.toml", join(workspace.root, "rust/crates/api/clippy.toml"));
        const lint = await runNx(workspace, ["run", "api:lint"], { CLIPPY_CONF_DIR: undefined });
        expectStatus(lint, 1);
        const output = taskOutput(lint.output, "api:lint");
        expect(output).toContain("too many arguments");
        expect(output).toContain(`nx-rust: Clippy takes its configuration from ${file} for`);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it(
    "warns on lint and replays the warning after removing clippy.toml above the repository",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/model/clippy.toml": "",
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      const file = join(dirname(workspace.root), "clippy.toml");
      const warning = `nx-rust: Clippy takes its configuration from ${file} for`;
      const key = async () => (await workspace.hashTasks(["api:lint"], { env }))["api:lint"].value;
      try {
        const before = await key();
        writeFileSync(file, threshold(5));
        expect(await key()).toBe(before);
        const graph = await runNx(workspace, ["show", "projects"], env);
        expect(graph.output).toContain(warning);
        expect(graph.output).toContain("Nx can restore a stale lint result");
        const lint = await runNx(workspace, ["run", "api:lint"], env);
        expectStatus(lint, 0);
        expect(taskOutput(lint.output, "api:lint")).toContain(warning);
        for (const task of ["model:lint", "api:check"]) {
          const result = await runNx(workspace, ["run", task], env);
          expectStatus(result, 0);
          expect(taskOutput(result.output, task)).not.toContain(warning);
        }

        rmSync(file);
        const calls = taskCalls(workspace).length;
        const hit = await runNx(workspace, ["run", "api:lint"], env);
        expectStatus(hit, 0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        expect(taskOutput(hit.output, "api:lint")).toContain(warning);
        expect((await runNx(workspace, ["show", "projects"], env)).output).not.toContain(warning);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "prefers the dot file and skips the ancestor warning for nearer files and explicit overrides",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const parent = dirname(workspace.root);
      const show = async (directory?: string) => {
        const result = await runNx(workspace, ["show", "projects"], { CLIPPY_CONF_DIR: directory });
        expectStatus(result, 0);
        return result.output;
      };
      const warning = "nx-rust: Clippy takes its configuration from ";
      try {
        writeFileSync(join(parent, "clippy.toml"), threshold(2));
        writeFileSync(join(parent, ".clippy.toml"), threshold(5));
        const both = await show();
        expect(both).toContain(warning + join(parent, ".clippy.toml"));
        expect(both).not.toContain(warning + join(parent, "clippy.toml"));
        expect(await show(parent)).not.toContain(warning);
        workspace.reset({
          "rust/.cargo/config.toml": `[env]\nCLIPPY_CONF_DIR = ${JSON.stringify(parent)}\n`,
        });
        expect(await show()).not.toContain(warning);
        workspace.reset({ "clippy.toml": "" });
        expect(await show()).not.toContain(warning);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "changes the key of lint, and of no other target, with the configuration file that clippy takes there",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const tasks = ["api:lint", "api:check", "api:test"];
      // The key of each task, by task, for the environment.
      const keys = async (env: Record<string, string | undefined>) => {
        const hashes = await workspace.hashTasks(tasks, { env });
        return Object.fromEntries(tasks.map((task) => [task, hashes[task].value]));
      };
      // Which tasks' keys differ between two states.
      const differing = (a: Record<string, string>, b: Record<string, string>) =>
        tasks.filter((task) => a[task] !== b[task]);
      try {
        const absolute = { CLIPPY_CONF_DIR: conf };
        // From the workspace root, where cargo runs clippy-driver.
        const fromWorkspace = { CLIPPY_CONF_DIR: relative(join(workspace.root, "rust"), conf) };
        const inner = { CLIPPY_CONF_DIR: join(conf, "inner") };
        const unset = { CLIPPY_CONF_DIR: undefined };

        write("clippy.toml", threshold(5));
        const before = {
          absolute: await keys(absolute),
          fromWorkspace: await keys(fromWorkspace),
          inner: await keys(inner),
          unset: await keys(unset),
        };
        write("clippy.toml", threshold(2));
        const changed = {
          absolute: await keys(absolute),
          fromWorkspace: await keys(fromWorkspace),
          inner: await keys(inner),
          unset: await keys(unset),
        };
        write(".clippy.toml", threshold(4));
        const dotFile = await keys(absolute);

        expect({
          absolute: differing(before.absolute, changed.absolute),
          fromWorkspace: differing(before.fromWorkspace, changed.fromWorkspace),
          // inner holds no file, so clippy takes its parent's.
          inner: differing(before.inner, changed.inner),
          unset: differing(before.unset, changed.unset),
          dotFile: differing(changed.absolute, dotFile),
        }).toEqual({
          absolute: ["api:lint"],
          fromWorkspace: ["api:lint"],
          inner: ["api:lint"],
          unset: [],
          dotFile: ["api:lint"],
        });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it("is printed by the runtime input without a path, and nothing of it where nothing sets it", () => {
    const repository = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-clippy-repo-")));
    try {
      mkdirSync(join(repository, "rust", "-"), { recursive: true });
      writeFileSync(join(repository, "rust", "-", "clippy.toml"), threshold(3));
      const print = (env: Record<string, string | undefined>, configured: string[] = []) => {
        const { CLIPPY_CONF_DIR: _inherited, ...rest } = process.env;
        return execFileSync("sh", ["-c", clippyConfigurationCommand("rust", configured)], {
          cwd: repository,
          env: { ...rest, ...env },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      };
      write("clippy.toml", threshold(2));
      write(".clippy.toml", threshold(4));
      const both = `.clippy.toml 33\n${threshold(4)}\nclippy.toml 33\n${threshold(2)}\nend of clippy configuration\n`;
      const environment = "CLIPPY_CONF_DIR of the environment\n";
      const configuration = (index: number) =>
        `CLIPPY_CONF_DIR of the Cargo configuration ${index}\n`;

      expect({
        unset: print({}),
        set: print({ CLIPPY_CONF_DIR: conf }),
        inner: print({ CLIPPY_CONF_DIR: join(conf, "inner") }),
        missing: print({ CLIPPY_CONF_DIR: join(conf, "missing") }),
        empty: print({ CLIPPY_CONF_DIR: "" }),
        // A folder named "-" below the workspace root, not the previous folder.
        dash: print({ CLIPPY_CONF_DIR: "-", OLDPWD: conf }),
        configured: print({}, [join(conf, "inner"), "-"]),
        both: print({ CLIPPY_CONF_DIR: conf }, [join(conf, "missing")]),
      }).toEqual({
        unset: "",
        set: `${environment}${both}`,
        inner: `${environment}${both}`,
        missing: `${environment}names no folder\n`,
        empty: `${environment}names no folder\n`,
        dash: `${environment}clippy.toml 33\n${threshold(3)}\nend of clippy configuration\n`,
        configured: `${configuration(1)}${both}${configuration(2)}clippy.toml 33\n${threshold(3)}\nend of clippy configuration\n`,
        both: `${environment}${both}${configuration(1)}names no folder\n`,
      });
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it("is named by Cargo's [env] as a string or as a table, relative to the workspace root or, with relative, to the folder of .cargo", () => {
    const above = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-clippy-env-")));
    try {
      const workspace = join(above, "ws");
      mkdirSync(join(workspace, ".cargo"), { recursive: true });
      mkdirSync(join(above, ".cargo"));
      writeFileSync(
        join(workspace, ".cargo", "config.toml"),
        '[env]\nCLIPPY_CONF_DIR = { value = "lint", relative = true, force = true }\n',
      );
      writeFileSync(join(above, ".cargo", "config.toml"), '[env]\nCLIPPY_CONF_DIR = "conf"\n');
      const home = join(above, "cargo-home");
      mkdirSync(home);
      writeFileSync(
        join(home, "config.toml"),
        '[env]\nCLIPPY_CONF_DIR = { value = "shared", relative = false }\nOTHER = "x"\n',
      );

      expect(configuredClippyFolders(workspace, { CARGO_HOME: home })).toEqual([
        join(workspace, "lint"),
        "conf",
        "shared",
      ]);
      expect(
        configuredClippyFolders(join(above, "other"), { CARGO_HOME: join(above, "none") }),
      ).toEqual(["conf"]);
    } finally {
      rmSync(above, { recursive: true, force: true });
    }
  });

  it(
    "changes the key of lint where Cargo's [env] names the folder, outside the repository or inside it, and the variable is unset",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const config = join(workspace.root, "rust", ".cargo", "config.toml");
      const inside = join(workspace.root, "rust", "lint");
      const cargoHome = join(conf, "cargo-home");
      mkdirSync(join(workspace.root, "rust", ".cargo"));
      mkdirSync(inside);
      mkdirSync(cargoHome);
      const tasks = ["api:lint", "api:test"];
      const lintKey = async (env: Record<string, string | undefined> = {}) =>
        (await workspace.hashTasks(tasks, { env: { CLIPPY_CONF_DIR: undefined, ...env } }))[
          "api:lint"
        ].value;
      try {
        // A folder outside the repository, as an absolute string.
        writeFileSync(config, `[env]\nCLIPPY_CONF_DIR = ${JSON.stringify(conf)}\n`);
        write("clippy.toml", threshold(5));
        const outsideBefore = await lintKey();
        write("clippy.toml", threshold(2));
        const outsideAfter = await lintKey();

        // A folder inside the repository that no other input covers, relative to the folder of .cargo.
        writeFileSync(config, '[env]\nCLIPPY_CONF_DIR = { value = "lint", relative = true }\n');
        writeFileSync(join(inside, "clippy.toml"), threshold(5));
        const insideBefore = await lintKey();
        writeFileSync(join(inside, "clippy.toml"), threshold(2));
        const insideAfter = await lintKey();

        // The Cargo home's configuration, which Nx does not hash and warns about.
        rmSync(config);
        writeFileSync(
          join(cargoHome, "config.toml"),
          '[env]\nCLIPPY_CONF_DIR = { value = ".", relative = true }\n',
        );
        const homeBefore = await lintKey({ CARGO_HOME: cargoHome });
        write("clippy.toml", threshold(4));
        const homeAfter = await lintKey({ CARGO_HOME: cargoHome });
        const shown = await runNx(workspace, ["show", "projects"], { CARGO_HOME: cargoHome });

        expect({
          outside: outsideBefore !== outsideAfter,
          inside: insideBefore !== insideAfter,
          home: homeBefore !== homeAfter,
          warned: shown.output.includes(
            `nx-rust: ${join(cargoHome, "config.toml")} sets [env] for the Cargo workspace in rust, but lies outside the repository, so Nx does not hash it`,
          ),
        }).toEqual({ outside: true, inside: true, home: true, warned: true });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  // Where clippy's folder comes from, and the clippy.toml there, relative to the repository root, or undefined for `conf`.
  const sources: [string, Record<string, string> | undefined, string | undefined][] = [
    ["CLIPPY_CONF_DIR in the environment", undefined, undefined],
    [
      "Cargo's [env] naming a folder inside the repository, relative to the folder of .cargo",
      {
        "rust/.cargo/config.toml": '[env]\nCLIPPY_CONF_DIR = { value = "lint", relative = true }\n',
      },
      "rust/lint/clippy.toml",
    ],
  ];

  it.each(sources)(
    "with %s, runs a lint that passed before the threshold in its clippy.toml was lowered, and fails it",
    async (_case, files, inside) => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/api/src/lib.rs": threeArguments,
        ...Object.fromEntries(
          Object.entries(files ?? {}).map(([path, text]) => [
            path,
            text === "absolute" ? `[env]\nCLIPPY_CONF_DIR = ${JSON.stringify(conf)}\n` : text,
          ]),
        ),
      });
      const env = { CLIPPY_CONF_DIR: files === undefined ? conf : undefined };
      const file = inside === undefined ? join(conf, "clippy.toml") : join(workspace.root, inside);
      mkdirSync(dirname(file), { recursive: true });
      // Runs api:lint and says whether cargo ran.
      const lint = async (expected: number) => {
        const calls = taskCalls(workspace).length;
        expectStatus(await runNx(workspace, ["run", "api:lint"], env), expected);
        return taskCalls(workspace).length > calls;
      };
      try {
        writeFileSync(file, threshold(5));
        const first = await lint(0);
        const again = await lint(0);
        writeFileSync(file, threshold(2));
        const lowered = await lint(1);

        expect({ first, again, lowered }).toEqual({
          first: true,
          again: false,
          lowered: true,
        });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});
