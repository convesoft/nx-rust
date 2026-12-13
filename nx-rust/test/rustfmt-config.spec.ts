import {
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Env, FixtureWorkspace, HARNESS_TIMEOUT, runNx, taskCalls, taskOutput } from "./harness";

describe("unhashed rustfmt configuration", () => {
  /** A home folder and a configuration folder of their own, outside the repository. */
  let home: string;
  let xdg: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-home-")));
    xdg = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-xdg-")));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  });

  /**
   * The environment with `HOME` and `XDG_CONFIG_HOME` set to those folders,
   * and the toolchains and Cargo home that the real home folder gives,
   * which rustup and cargo would otherwise look for in `HOME`.
   */
  const environment = (): Env => ({
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"),
    CARGO_HOME: process.env.CARGO_HOME ?? join(homedir(), ".cargo"),
  });

  const warning = (file: string) =>
    `nx-rust: rustfmt takes its configuration from ${file} for source files in the Cargo workspace in rust with no nearer .rustfmt.toml or rustfmt.toml.`;
  const remedy = "Add a rustfmt.toml to the repository root or run `nx reset` after each change.";

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each(["true", "false"])(
    "reruns fmt-check after an edit behind a visible link to an external file with NX_DAEMON=%s",
    async (daemon) => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const env = { ...environment(), NX_DAEMON: daemon };
      const task = "model:fmt-check";
      const check = () => runNx(workspace, ["run", task], env);
      try {
        const target = join(home, "format.toml");
        writeFileSync(target, "tab_spaces = 4\n");
        const link = join(workspace.root, "rust/crates/model/rustfmt.toml");
        symlinkSync(target, link);
        // Nx can reread a newly created link. Use the timestamp of an older checkout.
        const minuteAgo = Date.now() / 1000 - 60;
        lutimesSync(link, minuteAgo, minuteAgo);
        expect((await check()).status).toBe(0);
        const calls = taskCalls(workspace).length;
        expect((await check()).status).toBe(0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        expect(workspace.daemonLog() !== "").toBe(daemon === "true");
        writeFileSync(target, "tab_spaces = 2\n");
        const result = await check();
        expect(result.status).toBe(1);
        expect(taskOutput(result.output, task)).toContain("Diff in");
        expect(result.output).not.toContain("rustfmt takes its configuration");
      } finally {
        if (daemon === "true") {
          await workspace.nx(["daemon", "--stop"], env);
        }
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // rustfmt takes `Library/Application Support` in the home folder for the
  // configuration folder on macOS, where XDG_CONFIG_HOME does not count.
  const cases: [string, () => string][] = [
    ["~/.rustfmt.toml", () => join(home, ".rustfmt.toml")],
    ...(process.platform === "darwin"
      ? []
      : ([
          ["$XDG_CONFIG_HOME/rustfmt/rustfmt.toml", () => join(xdg, "rustfmt", "rustfmt.toml")],
        ] as [string, () => string][])),
  ];

  // @mara verifies REQ-INPUT-FILES
  it.each(cases)(
    "names %s when the graph is created and in the fmt-check and fmt tasks of the crates, in no other task and in no key",
    async (_case, location) => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const env = environment();
      const file = location();
      try {
        const tasks = ["api:fmt-check", "api:lint", "api:test", "model:fmt-check"];
        const without = await workspace.hashTasks(tasks, { env });
        mkdirSync(dirname(file), { recursive: true });
        // Two spaces where the fixture's sources indent by four.
        writeFileSync(file, "tab_spaces = 2\n");
        const withIt = await workspace.hashTasks(tasks, { env });
        const shown = await runNx(workspace, ["show", "projects"], env);
        const check = await runNx(workspace, ["run", "api:fmt-check"], env);
        const fmt = await runNx(workspace, ["run", "model:fmt"], env);
        const lint = await runNx(workspace, ["run", "api:lint"], env);
        const printed = (output: string) => ({
          warning: output.includes(warning(file)),
          remedy: output.includes(remedy),
        });

        expect({
          shown: { status: shown.status, ...printed(shown.output) },
          // rustfmt applies the file: the fixture's formatting fails the check.
          check: { status: check.status, ...printed(taskOutput(check.output, "api:fmt-check")) },
          fmt: { status: fmt.status, ...printed(taskOutput(fmt.output, "model:fmt")) },
          lint: { status: lint.status, ...printed(taskOutput(lint.output, "api:lint")) },
        }).toEqual({
          shown: { status: 0, warning: true, remedy: true },
          check: { status: 1, warning: true, remedy: true },
          fmt: { status: 0, warning: true, remedy: true },
          lint: { status: 0, warning: false, remedy: false },
        });
        for (const task of tasks) {
          expect({ task, hash: withIt[task].value }).toEqual({ task, hash: without[task].value });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "is not printed where a rustfmt.toml at the repository root covers every crate",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", { "rustfmt.toml": "" });
      const env = environment();
      try {
        writeFileSync(join(home, ".rustfmt.toml"), "tab_spaces = 2\n");
        const shown = await runNx(workspace, ["show", "projects"], env);
        const check = await runNx(workspace, ["run", "api:fmt-check"], env);

        expect({
          shown: shown.status,
          check: check.status,
          warned: `${shown.output}${check.output}`.includes("rustfmt takes its configuration"),
        }).toEqual({ shown: 0, check: 0, warned: false });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-INPUT-FILES
  it(
    "judges a crate from the folder of each target's source file, not from its manifest's",
    async () => {
      // model's library lies in ..config, beside no configuration file,
      // while model's and api's folders hold one each.
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/crates/model/Cargo.toml": (manifest) =>
          `${manifest}\n[lib]\npath = "../../../..config/model.rs"\n`,
        "..config/model.rs": 'pub fn name() -> &\'static str {\n    "model"\n}\n',
        "rust/crates/model/rustfmt.toml": "",
        "rust/crates/api/rustfmt.toml": "",
      });
      const env = environment();
      const file = join(home, ".rustfmt.toml");
      try {
        writeFileSync(file, "tab_spaces = 2\n");
        const model = await runNx(workspace, ["run", "model:fmt-check"], env);
        const api = await runNx(workspace, ["run", "api:fmt-check"], env);

        expect({
          model: {
            status: model.status,
            warned: taskOutput(model.output, "model:fmt-check").includes(warning(file)),
          },
          api: {
            status: api.status,
            warned: taskOutput(api.output, "api:fmt-check").includes(
              "rustfmt takes its configuration",
            ),
          },
        }).toEqual({ model: { status: 1, warned: true }, api: { status: 0, warned: false } });
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "reports each ignored file selected by a target and skips shadowed files",
    async () => {
      const library = "rust/crates/api/src/.rustfmt.toml";
      const build = "rust/crates/api/rustfmt.toml";
      const shadowed = "rust/crates/api/src/rustfmt.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        ".nxignore": `${library}\n${build}\n${shadowed}\n`,
        [library]: "tab_spaces = 4\n",
        [build]: "tab_spaces = 4\n",
        [shadowed]: "tab_spaces = 2\n",
      });
      try {
        const task = "api:fmt-check";
        const result = await runNx(workspace, ["run", task], environment());
        expect(result.status).toBe(0);
        const output = taskOutput(result.output, task);
        expect(output).toContain(warning(library));
        expect(output).toContain(warning(build));
        expect(output).not.toContain(warning(shadowed));
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each([".gitignore", ".nxignore"])(
    "warns when %s hides a nearer rustfmt file and a hit restores a passing check",
    async (ignore) => {
      const file = "rust/crates/model/src/.rustfmt.toml";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        [ignore]: `target/\n${file}\n`,
        "rustfmt.toml": "tab_spaces = 4\n",
      });
      const env = environment();
      const task = "model:fmt-check";
      const warning = `nx-rust: rustfmt takes its configuration from ${file} for`;
      const key = async () => (await workspace.hashTasks([task], { env }))[task].value;
      try {
        const first = await runNx(workspace, ["run", task], env);
        expect(first.status).toBe(0);
        expect(first.output).not.toContain("nx-rust: rustfmt takes");
        const before = await key();
        writeFileSync(join(workspace.root, file), "tab_spaces = 2\n");
        expect(await key()).toBe(before);
        const calls = taskCalls(workspace).length;
        const hit = await runNx(workspace, ["run", task], env);
        expect(hit.status).toBe(0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        expect(taskOutput(hit.output, task)).not.toContain(warning);
        const fresh = await runNx(workspace, ["run", task, "--skip-nx-cache"], env);
        expect(fresh.status).toBe(1);
        const output = taskOutput(fresh.output, task);
        expect(output).toContain("Diff in");
        expect(hit.output).toContain(warning);
        expect(output).toContain(warning);
        expect(output).toContain("Nx ignores this file");
        expect(output).toContain("nx reset");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each(["file", "link"])(
    "warns the outer crate but skips the nested owner and its dependent for a user %s",
    async (kind) => {
      const folder = "rust/crates/model/inner";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "rust/Cargo.toml":
          '[workspace]\nmembers = ["crates/*", "crates/model/inner"]\nresolver = "3"\n',
        "rust/crates/api/Cargo.toml": (manifest) =>
          `${manifest}\ninner = { path = "../model/inner" }\n`,
        [`${folder}/Cargo.toml`]:
          '[package]\nname = "inner"\nversion = "0.1.0"\nedition = "2024"\n',
        [`${folder}/src/lib.rs`]: "pub fn inner() {}\n",
      });
      const env = { ...environment(), HOME: kind === "file" ? join(workspace.root, folder) : home };
      const file = join(env.HOME, ".rustfmt.toml");
      const target = kind === "file" ? file : join(workspace.root, folder, "format.toml");
      const outer = "model:fmt-check";
      const inner = "inner:fmt-check";
      const consumer = "api:fmt-check";
      const tasks = [outer, inner, consumer];
      try {
        if (kind === "link") {
          writeFileSync(target, "tab_spaces = 4\n");
          symlinkSync(target, file);
        }
        const before = await workspace.hashTasks(tasks, { env });
        writeFileSync(target, "tab_spaces = 2\n");
        const after = await workspace.hashTasks(tasks, { env });
        expect(after[inner].value).not.toBe(before[inner].value);
        expect(after[consumer].value).not.toBe(before[consumer].value);
        expect(after[outer].value).toBe(before[outer].value);
        const model = await runNx(workspace, ["run", outer], env);
        expect(model.status).toBe(1);
        const nested = await runNx(workspace, ["run", inner], env);
        expect(nested.status).toBe(0);
        const message = warning(kind === "file" ? `${folder}/.rustfmt.toml` : file);
        const api = await runNx(workspace, ["run", consumer], env);
        expect(api.status).toBe(1);
        expect(taskOutput(api.output, consumer)).not.toContain(message);
        expect(taskOutput(nested.output, inner)).not.toContain(message);
        expect(taskOutput(model.output, outer)).toContain(message);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  // @mara verifies REQ-INPUT-FILES
  it.each([".gitignore", ".nxignore"])(
    "warns when %s hides HOME inside the crate even when a cache hit omits the new warning",
    async (ignore) => {
      const folder = "rust/crates/api/user";
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        [ignore]: `target/\n${folder}/\n`,
      });
      const env = { ...environment(), HOME: join(workspace.root, folder) };
      const task = "api:fmt-check";
      const warning = `nx-rust: rustfmt takes its configuration from ${folder}/.rustfmt.toml`;
      try {
        mkdirSync(env.HOME);
        const first = await runNx(workspace, ["run", task], env);
        expect(first.status).toBe(0);
        writeFileSync(join(env.HOME, ".rustfmt.toml"), "tab_spaces = 2\n");
        const calls = taskCalls(workspace).length;
        const hit = await runNx(workspace, ["run", task], env);
        expect(hit.status).toBe(0);
        expect(taskCalls(workspace)).toHaveLength(calls);
        expect(hit.output).toContain(warning);
        expect(taskOutput(hit.output, task)).not.toContain(warning);
        const fresh = await runNx(workspace, ["run", task, "--skip-nx-cache"], env);
        expect(fresh.status).toBe(1);
        const output = taskOutput(fresh.output, task);
        expect(output).toContain(warning);
        expect(output).toContain("Nx ignores this file");
        expect(output).not.toContain("outside the folders");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // XDG_CONFIG_HOME does not count on macOS.
  (process.platform === "darwin" ? describe.skip : describe)(
    "with a per-user file in the repository",
    () => {
      // @mara verifies REQ-INPUT-FILES
      it(
        "warns only the other crates when XDG_CONFIG_HOME links into a crate under ..config",
        async () => {
          const workspace = FixtureWorkspace.create("subfolder-workspace");
          const config = join(workspace.root, "rust", "crates", "api", "..config");
          const env = environment();
          try {
            mkdirSync(join(config, "rustfmt"), { recursive: true });
            symlinkSync(join(config, "rustfmt"), join(xdg, "rustfmt"));
            const tasks = ["api:fmt-check", "model:fmt-check"];
            const before = await workspace.hashTasks(tasks, { env });
            writeFileSync(join(config, "rustfmt", "rustfmt.toml"), "tab_spaces = 2\n");
            const after = await workspace.hashTasks(tasks, { env });
            expect(after["api:fmt-check"].value).not.toBe(before["api:fmt-check"].value);
            expect(after["model:fmt-check"].value).toBe(before["model:fmt-check"].value);
            const shown = await runNx(workspace, ["show", "projects"], env);
            const model = await runNx(workspace, ["run", "model:fmt-check"], env);
            const api = await runNx(workspace, ["run", "api:fmt-check"], env);
            const inside = warning("rust/crates/api/..config/rustfmt/rustfmt.toml");

            expect({
              shown: shown.output.includes(inside),
              visible: shown.output.includes(
                inside + "\nThis file lies outside the folders of those crates.",
              ),
              model: taskOutput(model.output, "model:fmt-check").includes(inside),
              api: taskOutput(api.output, "api:fmt-check").includes(
                "rustfmt takes its configuration",
              ),
            }).toEqual({ shown: true, visible: true, model: true, api: false });
          } finally {
            workspace.remove();
          }
        },
        HARNESS_TIMEOUT,
      );
    },
  );
});
