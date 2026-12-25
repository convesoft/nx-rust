import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { cratesBelowPathsFolder } from "../src/cargo/paths-crates";
import { readRedirections } from "../src/cargo/redirections";
import {
  applyFileChanges,
  expectStatus,
  FileChanges,
  FixtureGraph,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  runNx,
  testEnvironment,
  taskOutput,
} from "./harness";

// Tests for crates that [patch], [replace] and
// paths redirect dependencies to. graph.spec.ts checks the edges of
// patched-workspaces as committed, where rust/Cargo.toml patches model,
// types and fork; here the same redirections come from elsewhere. The
// crates with a project behind a redirected crate without one are checked
// here with their keys as well.

describe("reading redirections", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-redirections-")));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, content: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  /** The redirections of the workspace in `folder`, with paths relative to the temporary root. */
  async function read(folder: string, env: NodeJS.ProcessEnv = {}): Promise<string[][]> {
    const { redirections } = await readRedirections(join(root, folder), {
      CARGO_HOME: join(root, "cargo-home"),
      ...env,
    });
    return redirections.map(({ table, folder, file }) => [
      table,
      relative(root, folder) || ".",
      relative(root, file),
    ]);
  }

  it("takes [patch] and [replace] entries with a path from the root manifest, against its folder", async () => {
    write(
      "ws/Cargo.toml",
      [
        "[workspace]",
        "[patch.crates-io]",
        'model = { path = "crates/model" }',
        'remote = { git = "https://example.com/remote.git" }',
        '[patch."https://example.com/types.git"]',
        'types = { path = "../shared/types", package = "types" }',
        "[replace]",
        '"fork:0.1.0" = { path = "/abs/fork" }',
        '"other:0.1.0" = { git = "https://example.com/other.git" }',
      ].join("\n"),
    );

    expect(await read("ws")).toEqual([
      ["patch", "ws/crates/model", "ws/Cargo.toml"],
      ["patch", "shared/types", "ws/Cargo.toml"],
      ["replace", relative(root, "/abs/fork"), "ws/Cargo.toml"],
    ]);
  });

  it("takes [patch] and paths from .cargo/config.toml or .cargo/config in the workspace folder and above, against the folder that holds .cargo", async () => {
    write("ws/Cargo.toml", "[workspace]\n");
    write("ws/.cargo/config", 'paths = ["local/lexer"]\n');
    write(".cargo/config.toml", '[patch.crates-io]\ntypes = { path = "shared/types" }\n');
    write("ws/crates/api/.cargo/config.toml", '[patch.crates-io]\nignored = { path = "x" }\n');

    expect(await read("ws")).toEqual([
      ["paths", "ws/local/lexer", "ws/.cargo/config"],
      ["patch", "shared/types", ".cargo/config.toml"],
    ]);
  });

  it("follows include in either form, against the folder above the included file's folder", async () => {
    write("ws/Cargo.toml", "[workspace]\n");
    write(
      "ws/.cargo/config.toml",
      'include = ["patches.toml", { path = "../conf/deep/more.toml" }]\n',
    );
    write("ws/.cargo/patches.toml", '[patch.crates-io]\nmodel = { path = "crates/model" }\n');
    write("ws/conf/deep/more.toml", 'paths = ["../vendor/lexer"]\n');

    expect(await read("ws")).toEqual([
      ["patch", "ws/crates/model", "ws/.cargo/patches.toml"],
      ["paths", "ws/vendor/lexer", "ws/conf/deep/more.toml"],
    ]);
  });

  it("reads the Cargo home's configuration, against the folder that holds the Cargo home", async () => {
    write("ws/Cargo.toml", "[workspace]\n");
    write("cargo-home/config.toml", '[patch.crates-io]\nmodel = { path = "ws/crates/model" }\n');

    expect(await read("ws")).toEqual([["patch", "ws/crates/model", "cargo-home/config.toml"]]);
  });

  it("ignores [patch] in a member's manifest, which cargo ignores too", async () => {
    write("ws/Cargo.toml", '[workspace]\nmembers = ["crates/api"]\n');
    write(
      "ws/crates/api/Cargo.toml",
      '[package]\nname = "api"\n[patch.crates-io]\nmodel = { path = "../model" }\n',
    );

    expect(await read("ws")).toEqual([]);
  });

  it("fails, naming the file and what to do, when a file it reads is no valid TOML", async () => {
    write("ws/Cargo.toml", "[workspace]\n");
    write("ws/.cargo/config.toml", "paths = [\n");

    // Cargo rejects such a file first, so the message asks for a report of
    // a file that cargo accepts.
    const failure = read("ws");
    await expect(failure).rejects.toThrow(join(root, "ws/.cargo/config.toml"));
    await expect(failure).rejects.toThrow(
      "If cargo accepts the file, please report this at https://github.com/convesoft/nx-rust/issues.",
    );
  });
});

/** Each edge as source and target, sorted. */
function edges(graph: FixtureGraph): [string, string][] {
  return graph.dependencies
    .map((edge): [string, string] => [edge.source, edge.target])
    .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Runs `task` and says whether its own output, after its header and below
 * what graph creation printed, holds `text`.
 */
async function printedByTask(
  workspace: FixtureWorkspace,
  task: string,
  text: string,
  env: Record<string, string> = {},
): Promise<{ task: string; warned: boolean }> {
  const { status, output } = await runNx(workspace, ["run", task], env);
  expectStatus({ status, output }, 0, task);
  return { task, warned: taskOutput(output, task).includes(text) };
}

/** rust/Cargo.toml with only the given lines below its [workspace] table. */
function rootManifest(...lines: string[]): string {
  return ['[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n', ...lines].join("\n") + "\n";
}

/**
 * The committed edges as `paths = ["crates/model"]` changes them: cargo
 * takes model's path dependencies util, a normal one, and harness, a
 * dev-dependency, from the entry as well. api and viaw, which have registry
 * dependencies and which neither reaches, may use both. util and harness
 * may only possibly use each other, and so may harness and model now, so
 * none of these uses is an edge: harness gets model's files as inputs in
 * place of its edge to model, while model keeps its dev-dependency edge to
 * harness.
 */
function withModelPathDependencies(committed: [string, string][]): [string, string][] {
  const added: [string, string][] = [
    ["api", "harness"],
    ["api", "util"],
    ["viaw", "harness"],
    ["viaw", "util"],
  ];
  return [...committed.filter(([from, to]) => from !== "harness" || to !== "model"), ...added].sort(
    (a, b) => compare(a[0], b[0]) || compare(a[1], b[1]),
  );
}

/** The [patch.crates-io] table of the fixture without model. */
const patchWithoutModel = [
  "[patch.crates-io]",
  'types = { path = "../shared/crates/types" }',
  'fork = { path = "../third_party/fork" }',
];

describe("finding the crates below a paths folder", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-paths-crates-")));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function crate(
    folder: string,
    manifest = '[package]\nname = "model"\nversion = "0.1.0"\n',
  ): void {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, "Cargo.toml"), manifest);
  }

  /** The crates found below `folder`, relative to the temporary root. */
  function found(folder: string): string[] {
    return cratesBelowPathsFolder(join(root, folder)).map((crate) => relative(root, crate));
  }

  it("takes every crate to any depth, as cargo does, also below another crate and in a nested workspace", () => {
    crate("local/model");
    crate("local/a/b/c/d/e/model");
    crate("local/outer");
    crate("local/outer/inner");
    crate("local/nested", '[workspace]\nmembers = ["member"]\n');
    crate("local/nested/member");
    crate("local/broken", "not toml [\n");
    crate("local/vendored");
    writeFileSync(join(root, "local/vendored/.cargo-checksum.json"), "{}\n");
    crate("local/target/model");

    expect(found("local")).toEqual([
      "local/a/b/c/d/e/model",
      "local/broken",
      "local/model",
      "local/nested",
      "local/nested/member",
      "local/outer",
      "local/outer/inner",
      // No Cargo.toml beside this target folder.
      "local/target/model",
      "local/vendored",
    ]);
  });

  it("skips what cargo skips: hidden folders, folders holding .git and target beside a manifest", () => {
    crate("local/.hidden/model");
    crate("local/repository/model");
    mkdirSync(join(root, "local/repository/.git"));
    crate("local/submodule/model");
    writeFileSync(join(root, "local/submodule/.git"), "gitdir: ../.git/modules/submodule\n");
    crate("local/kept");
    crate("local/kept/target/model");
    crate("local/kept/deeper/target/model");
    crate("local/target/model");
    writeFileSync(join(root, "local/Cargo.toml"), '[package]\nname = "top"\nversion = "0.1.0"\n');

    expect(found("local")).toEqual(["local", "local/kept", "local/kept/deeper/target/model"]);
  });

  it("finds nothing for a folder that does not exist", () => {
    expect(found("missing")).toEqual([]);
  });
});

describe("edges to redirected crates", () => {
  let committed: [string, string][];

  beforeAll(async () => {
    committed = edges(await loadFixtureGraph("patched-workspaces"));
  }, HARNESS_TIMEOUT);

  // @mara verifies REQ-DEPENDENCY-EDGES
  it.each<[string, FileChanges]>([
    [
      "[patch] in the workspace's .cargo/config.toml",
      {
        "rust/Cargo.toml": rootManifest(...patchWithoutModel),
        "rust/.cargo/config.toml": '[patch.crates-io]\nmodel = { path = "crates/model" }\n',
      },
    ],
    [
      // Cargo rejects [replace] beside [patch], so all three go there.
      "[replace]",
      {
        "rust/Cargo.toml": rootManifest(
          "[replace]",
          '"model:0.1.0" = { path = "crates/model" }',
          '"types:0.1.0" = { path = "../shared/crates/types" }',
          '"fork:0.1.0" = { path = "../third_party/fork" }',
        ),
      },
    ],
  ])(
    "are the same with model redirected through %s",
    async (_how, files) => {
      const graph = await loadFixtureGraph("patched-workspaces", { files });

      expect(edges(graph)).toEqual(committed);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it(
    "come from paths in the workspace's .cargo/config.toml also for the path dependencies of the crate it names",
    async () => {
      const graph = await loadFixtureGraph("patched-workspaces", {
        files: {
          "rust/Cargo.toml": rootManifest(...patchWithoutModel),
          "rust/.cargo/config.toml": 'paths = ["crates/model"]\n',
        },
      });

      expect(edges(graph)).toEqual(withModelPathDependencies(committed));
      expect(graph.projects.harness.targets.check.inputs).toEqual(
        expect.arrayContaining(["{workspaceRoot}/rust/crates/model/**/*"]),
      );
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it.each([["a .cargo/config.toml", ".gitignore", { ".gitignore": "target/\nrust/.cargo/\n" }]])(
    "come from %s that %s leaves out of the files that Nx reads, with a warning that names the file",
    async (subject, _ignoreFile, ignore) => {
      // The Nx daemon does not create the graph again when such a file
      // changes.
      const config = subject !== "the root manifest";
      const file = config ? "rust/.cargo/config.toml" : "rust/Cargo.toml";
      const workspace = FixtureWorkspace.create(
        "patched-workspaces",
        config
          ? {
              "rust/Cargo.toml": rootManifest(...patchWithoutModel),
              "rust/.cargo/config.toml": '[patch.crates-io]\nmodel = { path = "crates/model" }\n',
            }
          : {},
      );
      // A configuration file names what it sets; the root manifest only its
      // redirections.
      const texts = config
        ? [
            "nx-rust: rust/.cargo/config.toml sets [patch] for the Cargo workspace in rust, but an ignore rule leaves it out of the files that Nx reads, so Nx does not hash it, and a result cached before a change to it can be restored afterwards.",
            "It redirects dependencies through [patch]; with the Nx daemon, the graph's edges follow a change to it only once Nx creates the graph again.",
            'Stop ignoring it to have Nx hash it, or run `nx reset` after each change to it; --skip-nx-cache covers only the command it is given to (see "Cargo configuration that Nx does not hash" in the nx-rust caching guide).',
          ]
        : [
            "nx-rust: rust/Cargo.toml redirects dependencies of the Cargo workspace in rust through [patch], so nx-rust gives the crates that may use the redirected crates edges to them.",
            "An ignore rule, such as one in .gitignore or .nxignore, leaves the file out of the files that Nx reads, so Nx does not see when it changes: with the Nx daemon, the graph keeps these edges until a file that Nx reads changes or the daemon restarts (`nx reset`).",
            "To let Nx follow the redirections, stop ignoring the file, or run `nx reset` after each change to it.",
          ];
      const start = `nx-rust: ${file} `;
      try {
        const seen = await workspace.nx(["show", "projects"]);
        applyFileChanges(workspace.root, ignore);
        const graph = await workspace.graph();
        const shown = await workspace.nx(["show", "projects"]);

        // Without its root manifest, the workspace has no project of its own.
        expect(edges(graph)).toEqual(
          committed.filter(([source, target]) => config || ![source, target].includes("rust")),
        );
        expectStatus(seen, 0);
        expect(seen.output).not.toContain(start);
        expectStatus(shown, 0);
        for (const text of texts) {
          expect(shown.output).toContain(text);
        }
        // A task of rust's member repeats it, and one of shared's does not.
        for (const [task, warned] of [
          ["api:fmt-check", true],
          ["types:fmt-check", false],
        ] as const) {
          expect(await printedByTask(workspace, task, start)).toEqual({ task, warned });
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "come from a member whose registry dependency is behind a path crate of another workspace",
    async () => {
      // shared redirects nothing, so link has no edge to model; built in
      // rust, link gets the crates of rust's [patch].
      const graph = await loadFixtureGraph("patched-workspaces", {
        files: {
          "shared/crates/link/Cargo.toml":
            '[package]\nname = "link"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\nmodel = "0.1"\n',
          "shared/crates/link/src/lib.rs": "",
          "rust/crates/plain/Cargo.toml": (manifest) =>
            `${manifest}\n[dependencies]\nlink = { path = "../../../shared/crates/link" }\n`,
        },
      });

      expect(edges(graph)).toEqual(
        [
          ...committed,
          ["plain", "link"],
          ["plain", "model"],
          ["plain", "types"],
          ["shared", "link"],
        ].sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1])),
      );
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it(
    "make nx affected select every member that may use a patched crate",
    async () => {
      const workspace = FixtureWorkspace.create("patched-workspaces");
      try {
        const { status, output } = await workspace.nx([
          "show",
          "projects",
          "--affected",
          "--files=rust/crates/model/src/lib.rs",
          "--json",
        ]);

        expectStatus({ status, output }, 0);
        // util has no edge to model, which depends on it, but its targets
        // hash model's folder; plain has no
        // registry dependency.
        expect(JSON.parse(output.slice(output.indexOf("["))).sort()).toEqual([
          "api",
          "harness",
          "model",
          "rust",
          "util",
          "viaw",
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it(
    "are left out both ways between two redirected crates that may only possibly use each other",
    async () => {
      const graph = await loadFixtureGraph("patched-workspaces", {
        files: {
          "rust/Cargo.toml": (manifest) =>
            `${manifest}util = { path = "crates/util" }\nharness = { path = "crates/harness" }\n`,
        },
      });

      expect(edges(graph)).not.toContainEqual(["util", "harness"]);
      expect(edges(graph)).not.toContainEqual(["harness", "util"]);
      // The positive control: both keep their direct edge to types.
      expect(edges(graph)).toContainEqual(["util", "types"]);
      expect(edges(graph)).toContainEqual(["harness", "types"]);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it(
    "come from a git dependency that [patch] redirects to a crate of the repository",
    async () => {
      const workspace = FixtureWorkspace.create("patched-workspaces");
      try {
        // A git repository outside the repository holds remote 0.1.0.
        const repository = join(dirname(workspace.root), "remote.git");
        mkdirSync(join(repository, "src"), { recursive: true });
        writeFileSync(
          join(repository, "Cargo.toml"),
          '[package]\nname = "remote"\nversion = "0.1.0"\nedition = "2024"\n',
        );
        writeFileSync(join(repository, "src/lib.rs"), "");
        const git = (...args: string[]) =>
          execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
            cwd: repository,
            env: testEnvironment(),
          });
        git("init", "-q");
        git("add", "-A");
        git("commit", "-q", "-m", "remote");
        const url = `file://${repository}`;
        applyFileChanges(workspace.root, {
          "rust/Cargo.toml": (manifest) =>
            `${manifest}\n[patch."${url}"]\nremote = { path = "../shared/crates/remote" }\n`,
          "shared/crates/remote/Cargo.toml":
            '[package]\nname = "remote"\nversion = "0.1.0"\nedition = "2024"\n',
          "shared/crates/remote/src/lib.rs": "",
          "rust/crates/plain/Cargo.toml": (manifest) =>
            `${manifest}\n[dependencies]\nremote = { git = "${url}" }\n`,
        });

        const graph = await workspace.graph();
        const affected = await workspace.nx([
          "show",
          "projects",
          "--affected",
          "--files=shared/crates/remote/src/lib.rs",
          "--json",
        ]);

        // plain's only dependency is the git one, so its edge is the direct one.
        expect(edges(graph)).toContainEqual(["plain", "remote"]);
        expect(JSON.parse(affected.output.slice(affected.output.indexOf("[")))).toContain("plain");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DEPENDENCY-EDGES
  it(
    "cover every crate with a project that cargo builds for a member",
    async () => {
      const workspace = FixtureWorkspace.create("patched-workspaces");
      try {
        const graph = await workspace.graph();
        const nameByRoot = new Map(
          Object.entries(graph.projects).map(([name, project]) => [project.root, name]),
        );
        const members = ["api", "harness", "model", "plain", "util", "viaw"];
        const used = Object.fromEntries(
          members.map((member) => [
            member,
            cargoTree(join(workspace.root, "rust"), member)
              .map((folder) => nameByRoot.get(relative(workspace.root, folder)))
              .filter((name): name is string => name !== undefined && name !== member),
          ]),
        );
        // What cargo builds for a member that the graph does not reach from it.
        const missing = members.flatMap((member) =>
          used[member]
            .filter((name) => !reachable(graph, member).includes(name))
            .map((name) => `${member} -> ${name}`),
        );

        // The positive control: cargo builds model for api and viaw only
        // through the [patch], and for viaw through fork, which has no project.
        expect(used.api).toContain("model");
        expect(used.viaw).toContain("model");
        expect(missing).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("crates with a project behind a redirected crate without one", () => {
  const crate = (name: string) =>
    `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n`;
  // fork, which nx.json excludes and rust's [patch] redirects, depends by
  // path on plain, a member of rust, in place of model: cargo builds plain
  // for every member that uses fork. api uses fork directly, harness may use
  // it through its registry dependency on types, and lone may use it through
  // leaf, a crate of a directory source that has no report.
  const forkUsesPlain: FileChanges = {
    "third_party/fork/Cargo.toml": (manifest) =>
      manifest.replace('model = "0.1"', 'plain = { path = "../../rust/crates/plain" }'),
    "rust/crates/lone/Cargo.toml": `${crate("lone")}\n[dependencies]\nleaf = { path = "../../../third_party/leaf" }\n`,
    "rust/crates/lone/src/lib.rs": "",
    "third_party/leaf/Cargo.toml": crate("leaf"),
    "third_party/leaf/src/lib.rs": "",
    "third_party/leaf/.cargo-checksum.json": '{"files":{},"package":null}\n',
  };
  const plainSource = "rust/crates/plain/src/lib.rs";
  // api's use is direct, harness's possible and lone's assumed; types uses
  // nothing of rust.
  const tasks = ["api:test", "api:build", "harness:test", "lone:test", "types:test"];

  /** What a change in plain does: the graph before, which keys change and what `nx affected` selects. */
  async function changePlain(
    files: FileChanges,
    links: Record<string, string> = {},
  ): Promise<{ graph: FixtureGraph; keysDiffer: Record<string, boolean>; affected: string[] }> {
    const workspace = FixtureWorkspace.create("patched-workspaces", forkUsesPlain, files);
    try {
      for (const [link, target] of Object.entries(links)) {
        symlinkSync(target, join(workspace.root, link));
      }
      const graph = await workspace.graph();
      const before = await workspace.hashTasks(tasks);
      applyFileChanges(workspace.root, { [plainSource]: (current) => `${current}// changed\n` });
      const after = await workspace.hashTasks(tasks);
      const { status, output } = await runNx(workspace, [
        "show",
        "projects",
        "--affected",
        `--files=${plainSource}`,
        "--json",
      ]);
      expectStatus({ status, output }, 0);
      return {
        graph,
        keysDiffer: Object.fromEntries(
          tasks.map((task) => [task, before[task].value !== after[task].value]),
        ),
        // The JSON is the last line, after any warning of graph creation.
        affected: JSON.parse(output.trim().split("\n").pop()).sort(),
      };
    } finally {
      workspace.remove();
    }
  }

  // Every row names its links, also where it has none: Jest takes a test
  // function with more parameters than its row for one that calls `done`.
  it.each<[string, FileChanges, Record<string, string>]>([
    ["[patch], as rust/Cargo.toml has it", {}, {}],
    [
      // The reproduction of nxr-8sf4xw: cargo takes fork from below the
      // folder of the entry, not from the folder itself.
      "paths, with the crate below the entry's folder",
      {
        "rust/Cargo.toml": rootManifest(
          "[patch.crates-io]",
          'model = { path = "crates/model" }',
          'types = { path = "../shared/crates/types" }',
        ),
        "rust/.cargo/config.toml": 'paths = ["../third_party"]\n',
      },
      {},
    ],
  ])(
    "reach the members that use it through %s, with their keys and nx affected",
    async (_how, files, links) => {
      const { graph, keysDiffer, affected } = await changePlain(files, links);

      // Every member of rust that may use fork, and none of shared.
      expect(edges(graph).filter(([, target]) => target === "plain")).toEqual([
        ["api", "plain"],
        ["harness", "plain"],
        ["lone", "plain"],
        ["model", "plain"],
        ["rust", "plain"],
        ["util", "plain"],
        ["viaw", "plain"],
      ]);
      expect(keysDiffer).toEqual({
        "api:test": true,
        "api:build": true,
        "harness:test": true,
        "lone:test": true,
        "types:test": false,
      });
      expect(affected).toEqual([
        "api",
        "harness",
        "lone",
        "model",
        "plain",
        "rust",
        "util",
        "viaw",
      ]);
    },
    HARNESS_TIMEOUT,
  );

  // rust's [patch] keeps model and types; fork comes from below the folder
  // of paths, as in the reproduction of nxr-8sf4xw.
});

describe("the crates that cargo builds with a crate whose edge is left out", () => {
  const crate = (name: string, ...lines: string[]) =>
    [`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n`, ...lines, ""].join("\n");
  // In place of patched-workspaces' crates, rust has the members a, b, c and
  // d, and b depends on c by path. The graph and the keys need no registry
  // for the registry crates.
  const members: FileChanges = {
    rust: null,
    shared: null,
    third_party: null,
    "rust/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n',
    "rust/crates/a/Cargo.toml": crate("a"),
    "rust/crates/a/src/lib.rs": "",
    "rust/crates/b/Cargo.toml": crate("b", "[dependencies]", 'c = { path = "../c" }'),
    "rust/crates/b/src/lib.rs": "",
    "rust/crates/c/Cargo.toml": crate("c"),
    "rust/crates/c/src/lib.rs": "",
    "rust/crates/d/Cargo.toml": crate("d"),
    "rust/crates/d/src/lib.rs": "",
  };
  // x, which nx.json excludes, depends on b by path.
  const x: FileChanges = {
    "third_party/x/Cargo.toml": crate(
      "x",
      "[workspace]",
      "[dependencies]",
      'b = { path = "../../rust/crates/b" }',
    ),
    "third_party/x/src/lib.rs": "",
  };
  // d uses nothing, so its key is the control.

  it(
    "give the member each variable and command that the crates behind it add once, as for a path dependency without a project",
    async () => {
      // As in the first case above: a has no edge to b, which depends on c.
      // b and c add variables and a command, some twice and some that a has
      // already through its workspace's table or its targets. d depends by
      // path on p, which nx.json excludes, and both add SHARED.
      const table = (envInputs: string[], runtimeInputs: string[] = []) =>
        `\n[package.metadata.nx]\nenvInputs = ${JSON.stringify(envInputs)}\nruntimeInputs = ${JSON.stringify(runtimeInputs)}\n`;
      const workspace = FixtureWorkspace.create("patched-workspaces", members, x, {
        "rust/Cargo.toml": `${rootManifest(
          "[patch.crates-io]",
          'x = { path = "../third_party/x" }',
          'a = { path = "crates/a" }',
        )}\n[workspace.metadata.nx]\nenvInputs = ["WORKSPACE"]\n`,
        "rust/crates/a/Cargo.toml": crate("a", "[dependencies]", 'wrapper = "0.1"'),
        "rust/crates/b/Cargo.toml": (manifest) =>
          `${manifest}other = "0.1"\n${table(["SHARED", "B"], ["echo b"])}`,
        "rust/crates/c/Cargo.toml": (manifest) =>
          `${manifest}${table(["SHARED", "RUSTFLAGS", "WORKSPACE"], ["echo b"])}`,
        "rust/crates/d/Cargo.toml": (manifest) =>
          `${manifest}\n[dependencies]\np = { path = "../../../third_party/p" }\n${table(["SHARED"])}`,
        "third_party/p/Cargo.toml": `${crate("p", "[workspace]")}${table(["SHARED", "P"], ["echo p"])}`,
        "third_party/p/src/lib.rs": "",
      });
      let graph: FixtureGraph;
      try {
        graph = await workspace.graph();
      } finally {
        workspace.remove();
      }
      const { a, d } = graph.projects;
      const times = (inputs: unknown[], entry: object) =>
        inputs.filter((input) => JSON.stringify(input) === JSON.stringify(entry)).length;
      const added = [
        { env: "SHARED" },
        { env: "B" },
        { env: "RUSTFLAGS" },
        { env: "WORKSPACE" },
        { runtime: "echo b" },
      ];

      expect(edges(graph)).not.toContainEqual(["a", "b"]);
      expect(
        added.map((entry) => times([...a.namedInputs.default, ...a.targets.check.inputs], entry)),
      ).toEqual(added.map(() => 1));
      expect(
        [{ env: "SHARED" }, { env: "P" }, { env: "WORKSPACE" }, { runtime: "echo p" }].map(
          (entry) => times(d.namedInputs.default, entry),
        ),
      ).toEqual([1, 1, 1, 1]);
    },
    HARNESS_TIMEOUT,
  );
});

// The folders of the crates that `cargo tree` shows for a package with all
// three kinds of dependency, offline and from the lockfile.
function cargoTree(cwd: string, pkg: string): string[] {
  const output = execFileSync(
    "cargo",
    ["tree", "--offline", "--locked", "-p", pkg, "-e", "normal,build,dev", "--prefix", "none"],
    { cwd, env: testEnvironment(), encoding: "utf8" },
  );
  return output
    .split("\n")
    .map((line) => /\((\/[^)]*)\)/.exec(line)?.[1])
    .filter((folder): folder is string => folder !== undefined);
}

// The projects that `from` reaches through edges.
function reachable(graph: FixtureGraph, from: string): string[] {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const source = queue.shift();
    for (const edge of graph.dependencies) {
      if (edge.source === source && !seen.has(edge.target)) {
        seen.add(edge.target);
        queue.push(edge.target);
      }
    }
  }
  return [...seen].sort();
}
