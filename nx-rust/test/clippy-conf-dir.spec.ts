import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { configuredClippyFolders } from "../src/graph/clippy-input";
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
    "replays the ignored model configuration warning on lint hits even through a nonmember",
    async () => {
      const file = "rust/crates/model/.clippy.toml";
      const warning = `Clippy takes its configuration from ${file}`;
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ...client,
        ".gitignore": `target/\n${file}\n`,
        ".nxignore": "rust/mid/Cargo.toml\n",
        "rust/Cargo.toml": (manifest) => `${manifest}\nexclude = ["mid"]\n`,
        "rust/crates/model/src/lib.rs": threeArguments,
        "rust/crates/testkit/Cargo.toml": (manifest) =>
          `${manifest}\n[dependencies]\nmid = { path = "../../mid" }\n`,
        "rust/mid/Cargo.toml":
          '[package]\nname = "mid"\nversion = "0.1.0"\nedition = "2024"\n[dependencies]\nmodel = { path = "../crates/model" }\n',
        "rust/mid/src/lib.rs": "pub use model::name;\n",
        "rust/clippy.toml": threshold(5),
        [file]: threshold(5),
      });
      const env = { CLIPPY_CONF_DIR: undefined };
      const tasks = ["api:lint", "client:lint", "testkit:lint"];
      const lint = () =>
        runNx(
          workspace,
          ["run-many", "-t", "lint", "-p", "api,client,testkit,codegen", "--parallel=1"],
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
  // @mara verifies REQ-INPUT-FILES
  it.each([
    { ignored: "link", target: "config/threshold.toml", warned: true, runLint: true },
    { ignored: "target", target: "config/threshold.toml", warned: false, runLint: false },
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
