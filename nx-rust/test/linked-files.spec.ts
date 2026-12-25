import {
  cpSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  pluginWorkers,
  runNx,
  taskCalls,
} from "./harness";

// Configuration behind a symbolic link (nxr-j675ja). Nx keeps the hash of a
// link after an edit to the file behind it, unless the link is only moments
// old, so every link here is a minute old, like those of a checkout.
function link(workspace: FixtureWorkspace, file: string, target: string): void {
  const path = join(workspace.root, file);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  symlinkSync(relative(dirname(path), join(workspace.root, target)), path);
  const minuteAgo = Date.now() / 1000 - 60;
  lutimesSync(path, minuteAgo, minuteAgo);
}

const compiling = ["api:build", "api:check", "api:lint", "api:test"];
const everyTask = [...compiling, "api:fmt-check", "rust:lockfile"];
const modelManifest = (version: string) =>
  `[package]\nname = "model"\nversion = "${version}"\nedition = "2024"\n`;
// Members listed one by one, which `crates/*` would make of crates/.cargo too.
const rootManifest = (level: number) =>
  `[workspace]\nmembers = ["crates/api", "crates/codegen", "crates/model", "crates/testkit"]\nresolver = "3"\n\n[profile.dev]\nopt-level = ${level}\n`;

interface LinkCase {
  file: string;
  before: string;
  after: string;
  changed: string[];
  files?: FileChanges;
}

const cases: LinkCase[] = [
  ...[".cargo/config.toml", "rust/.cargo/config.toml", ".cargo/config"].map((file) => ({
    file,
    before: '[env]\nFLAVOUR = "a"\n',
    after: '[env]\nFLAVOUR = "b"\n',
    changed: everyTask,
  })),
  {
    file: "rust/.cargo/extra.toml",
    before: '[env]\nFLAVOUR = "a"\n',
    after: '[env]\nFLAVOUR = "b"\n',
    changed: everyTask,
    files: { "rust/.cargo/config.toml": 'include = ["extra.toml"]\n' },
  },
  {
    file: "rust/rust-toolchain.toml",
    before: '[toolchain]\nchannel = "stable"\n',
    after: '[toolchain]\nchannel = "stable"\nprofile = "minimal"\n',
    changed: everyTask,
  },
  {
    file: "rust/Cargo.toml",
    before: rootManifest(0),
    after: rootManifest(1),
    changed: everyTask,
  },
  {
    file: "rust/crates/model/Cargo.toml",
    before: modelManifest("0.1.0"),
    after: `${modelManifest("0.1.0")}description = "changed"\n`,
    changed: everyTask,
  },
  // Links that nxr-wdj7bz covers.
  {
    file: "rust/clippy.toml",
    before: "too-many-arguments-threshold = 5\n",
    after: "too-many-arguments-threshold = 2\n",
    changed: ["api:lint"],
  },
  {
    file: "rust/rustfmt.toml",
    before: "max_width = 100\n",
    after: "max_width = 60\n",
    changed: ["api:fmt-check"],
  },
];

// @mara verifies REQ-INPUT-FILES
it.each(cases)(
  "changes the keys with the file behind a linked $file",
  async ({ file, before, after, changed, files }) => {
    const workspace = FixtureWorkspace.create("subfolder-workspace", {
      ...files,
      "config/linked.toml": before,
    });
    const env = { CLIPPY_CONF_DIR: undefined };
    const keys = async () => {
      const hashes = await workspace.hashTasks(everyTask, { env });
      return everyTask.map((task) => hashes[task].value);
    };
    try {
      link(workspace, file, "config/linked.toml");
      const first = await keys();
      expect(await keys()).toEqual(first);
      writeFileSync(join(workspace.root, "config/linked.toml"), after);
      const second = await keys();
      expect(everyTask.filter((_, index) => first[index] !== second[index])).toEqual(changed);
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-INPUT-FILES
it.each([
  ["without the daemon", "a visible file", "false", "target/\n"],
  ["with the daemon", "a visible file", "true", "target/\n"],
  ["without the daemon", "a file that Nx ignores", "false", "target/\nconfig/\n"],
])(
  "builds again %s after an edit to %s behind a linked .cargo/config.toml",
  async (_mode, _target, daemon, gitignore) => {
    const config = (value: string) => `[env]\nFLAVOUR = "${value}"\n`;
    const workspace = FixtureWorkspace.create("subfolder-workspace", {
      ".gitignore": gitignore,
      "config/cargo.toml": config("a"),
      "rust/crates/model/src/main.rs": 'fn main() {\n    println!("{}", env!("FLAVOUR"));\n}\n',
    });
    // Runs the build and says whether cargo ran.
    const build = async () => {
      const calls = taskCalls(workspace).length;
      const result = await runNx(workspace, ["run", "model:build"], { NX_DAEMON: daemon });
      expectStatus(result, 0);
      return taskCalls(workspace).length > calls;
    };
    try {
      link(workspace, ".cargo/config.toml", "config/cargo.toml");
      const first = await build();
      const again = await build();
      writeFileSync(join(workspace.root, "config/cargo.toml"), config("b"));
      const edited = await build();
      const settled = await build();
      expect({ first, again, edited, settled }).toEqual({
        first: true,
        again: false,
        edited: true,
        settled: false,
      });
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT * 2,
);

// The daemon does not see an edit to an ignored file, so its graph lacks what
// the new content names until it creates the graph again.
// @mara verifies REQ-INPUT-FILES
it(
  "restores nothing while the daemon's graph is older than an ignored file behind a link",
  async () => {
    const flavour = (value: string) => `[env]\nFLAVOUR = "${value}"\n`;
    const workspace = FixtureWorkspace.create("subfolder-workspace", {
      ".gitignore": "target/\nconfig/\n",
      "config/parent.toml": flavour("first"),
      "config/child.toml": flavour("second"),
      "rust/crates/model/src/main.rs": 'fn main() {\n    println!("{}", env!("FLAVOUR"));\n}\n',
    });
    const write = (file: string, text: string) => writeFileSync(join(workspace.root, file), text);
    const build = async () => {
      const calls = taskCalls(workspace).length;
      const result = await runNx(workspace, ["run", "model:build"], { NX_DAEMON: "true" });
      expectStatus(result, 0);
      return { ran: taskCalls(workspace).length > calls, output: result.output };
    };
    const changed = ".cargo/config.toml has changed since Nx created the project graph";
    try {
      link(workspace, ".cargo/config.toml", "config/parent.toml");
      link(workspace, ".cargo/child.toml", "config/child.toml");
      const first = await build();
      expect(first.ran).toBe(true);
      expect(first.output).not.toContain(changed);
      expect((await build()).ran).toBe(false);
      write("config/parent.toml", 'include = ["child.toml"]\n');
      const included = await build();
      expect(included.ran).toBe(true);
      expect(included.output).toContain(changed);
      write("config/child.toml", flavour("third"));
      expect((await build()).ran).toBe(true);
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT * 2,
);

// @mara verifies REQ-INPUT-FILES
it(
  "selects the workspace in nx affected for every link between a linked .cargo/config.toml and its file",
  async () => {
    const workspace = FixtureWorkspace.create("subfolder-workspace", {
      "config/dev.toml": "[env]\n",
    });
    // Outside the repository, so that Nx does not see it.
    const graph = join(workspace.root, "..", "affected-linked.json");
    try {
      link(workspace, "config/active.toml", "config/dev.toml");
      link(workspace, ".cargo/config.toml", "config/active.toml");
      for (const file of [".cargo/config.toml", "config/active.toml", "config/dev.toml"]) {
        const { status, output } = await workspace.nx([
          "affected",
          "-t",
          "build",
          `--files=${file}`,
          `--graph=${graph}`,
        ]);
        expectStatus({ status, output }, 0);
        expect(Object.keys(JSON.parse(readFileSync(graph, "utf8")).tasks.tasks)).toContain(
          "api:build",
        );
      }
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// Nx combines the runtime inputs of a task in the order of their commands,
// which name folders of the checkout and the plugin.
// @mara verifies ADR-DECLARED-INPUTS
it(
  "gives checkouts in different folders, each with its own plugin, the same keys",
  async () => {
    const pluginName = "@convesoft/nx-rust";
    const keys = new Set<string>();
    for (let checkout = 0; checkout < 5; checkout++) {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        "config/linked.toml": '[env]\nCLIPPY_CONF_DIR = { value = "config", relative = true }\n',
        // The fixtures name the plugin by its path.
        "nx.json": (nxJson) => JSON.stringify({ ...JSON.parse(nxJson), plugins: [pluginName] }),
      });
      try {
        link(workspace, ".cargo/config.toml", "config/linked.toml");
        const installed = join(workspace.root, "node_modules", pluginName);
        // Beside the repository, where Nx does not see it.
        const copy = join(workspace.root, "..", "plugin");
        cpSync(realpathSync(installed), copy, { recursive: true, verbatimSymlinks: true });
        rmSync(installed);
        symlinkSync(copy, installed, "dir");
        // In new plugin workers, which load the plugin from the new folder.
        const env = { ...pluginWorkers, CLIPPY_CONF_DIR: undefined };
        const hashes = await workspace.hashTasks(everyTask, { env });
        keys.add(everyTask.map((task) => hashes[task].value).join(" "));
      } finally {
        workspace.remove();
      }
    }
    expect(keys.size).toBe(1);
  },
  HARNESS_TIMEOUT,
);
