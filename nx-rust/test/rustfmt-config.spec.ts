import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Env, expectStatus, FixtureWorkspace, HARNESS_TIMEOUT, runNx, taskOutput } from "./harness";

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

  // @mara verifies REQ-INPUT-FILES
  it(
    "names ~/.rustfmt.toml when the graph is created and in the fmt-check and fmt tasks of the crates, in no other task and in no key",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      const env = environment();
      const file = join(home, ".rustfmt.toml");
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

        expectStatus(shown, 0);
        // rustfmt applies the file: the fixture's formatting fails the check.
        expectStatus(check, 1);
        expectStatus(fmt, 0);
        expectStatus(lint, 0);
        expect({
          shown: printed(shown.output),
          check: printed(taskOutput(check.output, "api:fmt-check")),
          fmt: printed(taskOutput(fmt.output, "model:fmt")),
          lint: printed(taskOutput(lint.output, "api:lint")),
        }).toEqual({
          shown: { warning: true, remedy: true },
          check: { warning: true, remedy: true },
          fmt: { warning: true, remedy: true },
          lint: { warning: false, remedy: false },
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
        expectStatus(result, 0);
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
});
