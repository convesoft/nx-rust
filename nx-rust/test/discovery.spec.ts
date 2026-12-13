import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { CreateDependenciesContext, CreateNodesContext } from "@nx/devkit";
import plugin = require("../src");
import { registrationOf } from "../src/graph/registration";
import {
  CargoCall,
  discoveryProbeEntry,
  FileChanges,
  pluginEntry as fixturePlugin,
  FixtureName,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  metadataCall,
  pinnedToolchain,
  pinnedToolchainAvailable,
  ProbeRecord,
  runNx,
  testEnvironment,
  withoutColours,
  workspaceCall,
} from "./harness";

// Discovery checks cover which workspaces the plugin finds,
// which cargo calls that takes, and how it fails. The calls of each fixture's
// graph, also with the plugin's entry changed, are checked together with that
// graph in graph.spec.ts.

describe("workspace discovery through Nx", () => {
  // @mara verifies REQ-MULTI-WORKSPACE
  it.each(["one entry", "separate entries"])(
    "uses the workspace Cargo reports for each manifest across CARGO_HOME with %s",
    async (entries) => {
      const plugin = fixturePlugin();
      const workspace = FixtureWorkspace.create("two-workspaces", {
        "nx.json": JSON.stringify({
          plugins:
            entries === "one entry"
              ? [plugin]
              : [
                  { plugin, exclude: ["home/crate/**"] },
                  { plugin, include: ["home/crate/**"] },
                ],
        }),
        "Cargo.toml": (text) => text.replace('"crates/*"', '"crates/*", "home/*"'),
        "home/crate/Cargo.toml": crateManifest("inside"),
        "home/crate/src/lib.rs": "",
        "home/linked/Cargo.toml": `${crateManifest("linked")}workspace = "../.."\n`,
        "home/linked/src/lib.rs": "",
      });
      try {
        const env = { CARGO_HOME: join(workspace.root, "home"), NX_ISOLATE_PLUGINS: "false" };
        const graph = await workspace.graph(env);
        expect(graph.projects.inside).toBeDefined();
        expect(graph.projects.linked).toBeDefined();
        for (const project of Object.values(graph.projects)) {
          const output = execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
            cwd: join(workspace.root, project.root),
            env: testEnvironment(env),
            encoding: "utf8",
          });
          const root = JSON.parse(output).workspace_root;
          expect(project.metadata.cargo.workspaceManifest).toBe(
            relative(workspace.root, join(root, "Cargo.toml")),
          );
        }
        const metadata = workspace.cargoCalls().filter((call) => call.args[0] === "metadata");
        expect(sortedByJson(metadata)).toEqual(
          sortedByJson([workspaceCall("."), workspaceCall("tools"), workspaceCall("home/crate")]),
        );
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "names the failed workspace lookup when Cargo home has a workspace that omits the crate",
    async () => {
      const workspace = FixtureWorkspace.create("two-workspaces", {
        "Cargo.toml": (text) => text.replace('"crates/*"', '"crates/*", "home/crate"'),
        "home/Cargo.toml": "[workspace]\nmembers = []\n",
        "home/crate/Cargo.toml": crateManifest("inside"),
        "home/crate/src/lib.rs": "",
      });
      try {
        const graph = workspace.graph({ CARGO_HOME: join(workspace.root, "home") });
        await expect(graph).rejects.toThrow(
          "`cargo locate-project` failed for the Cargo workspace of home/crate/Cargo.toml",
        );
        await expect(graph).rejects.toThrow("current package believes it's in a workspace");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "reads a workspace at the root, one in a subfolder and a standalone crate with one call each",
    async () => {
      const graph = await loadFixtureGraph("two-workspaces", { files: standaloneXtask });

      // Graph creation reports separate workspaces at the same time, so the
      // order in which their calls reach the log is not fixed.
      expect(sortedByJson(graph.cargoCalls)).toEqual(
        sortedByJson([workspaceCall("."), workspaceCall("tools"), workspaceCall("xtask")]),
      );
      // Every member of the three: tools is the crate of its root manifest.
      expect(Object.keys(graph.projects).sort()).toEqual([
        "app",
        "cargo-workspace",
        "scaffold",
        "tools",
        "util",
        "xtask",
      ]);
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-SKIP-CRATES
  describe("skips crates that Nx does not hand to the plugin", () => {
    // standalone-crate reads tools/xtask without these changes (graph.spec.ts).
    it.each([
      ["ignored by .gitignore", { ".gitignore": "target/\ntools/\n" }],
      ["ignored by .nxignore", { ".nxignore": "tools/xtask\n" }],
      [
        "matched by exclude on the plugin entry",
        { "nx.json": pluginEntry({ exclude: ["tools/**"] }) },
      ],
    ])(
      "a crate %s",
      async (_situation, files: FileChanges) => {
        const graph = await loadFixtureGraph("standalone-crate", { files });

        expect(graph.cargoCalls).toEqual([workspaceCall("rust")]);
      },
      HARNESS_TIMEOUT,
    );

    it(
      "needs no further report for an ignored member that its workspace report covers",
      async () => {
        // api dev-depends on testkit, which then has no project.
        const graph = await loadFixtureGraph("subfolder-workspace", {
          files: { ".nxignore": "rust/crates/testkit\n" },
        });

        expect(graph.cargoCalls).toEqual([workspaceCall("rust")]);
        expect(Object.keys(graph.projects).sort()).toEqual(["api", "codegen", "model", "rust"]);
      },
      HARNESS_TIMEOUT,
    );
  });

  it(
    "reads a path dependency outside the repository from the workspace that uses it",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        // The fixture copy lies in "repo" inside a temporary folder, so this
        // crate lies next to the repository, not in it.
        "../outside/helper/Cargo.toml": crateManifest("helper"),
        "../outside/helper/src/lib.rs": "",
        "rust/crates/model/Cargo.toml": (manifest) =>
          `${manifest}\n[dependencies]\nhelper = { path = "../../../../outside/helper" }\n`,
      });
      try {
        await workspace.graph();

        expect(workspace.cargoCalls()).toEqual([
          workspaceCall("rust"),
          metadataCall("rust", join(dirname(workspace.root), "outside", "helper", "Cargo.toml")),
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "creates the graph offline, with an empty Cargo home, and writes no file",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace", {
        // A registry dependency that no Cargo home holds, and no lockfile.
        "rust/crates/model/Cargo.toml": (manifest) => `${manifest}\n[dependencies]\nserde = "1"\n`,
        "rust/Cargo.lock": null,
      });
      try {
        const cargoHome = join(dirname(workspace.root), "cargo-home");
        mkdirSync(cargoHome);
        const env = { CARGO_HOME: cargoHome, CARGO_NET_OFFLINE: "true" };
        const files = workspace.files();

        await workspace.graph(env);

        expect(workspace.cargoCalls()).toEqual([workspaceCall("rust")]);
        expect(workspace.files()).toEqual(files);
        expect(readdirSync(cargoHome)).toEqual([]);
        // The positive control: a report with dependency resolution fails in
        // the same setting.
        const full = spawnSync("cargo", ["metadata", "--format-version", "1"], {
          cwd: join(workspace.root, "rust"),
          env: testEnvironment(env),
          encoding: "utf8",
        });
        expect(full.status).not.toBe(0);
        expect(full.stderr).toContain("serde");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("failed discovery", () => {
  it(
    "fails graph creation, naming the manifest, when cargo cannot be found",
    async () => {
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      try {
        // The positive control: with cargo on PATH, the same workspace is read.
        await workspace.graph();
        expect(workspace.cargoCalls()).toEqual([workspaceCall("rust")]);

        // The harness puts the wrapper's folder first on PATH, so the wrapper
        // goes. Nx starts Node by its full path and needs nothing on PATH.
        rmSync(join(workspace.cargo.binDirectory, "cargo"));
        const empty = join(dirname(workspace.root), "empty");
        mkdirSync(empty);
        const graph = workspace.graph({ PATH: empty });

        await expect(graph).rejects.toThrow(GraphCreationError);
        await expect(graph).rejects.toThrow(
          /could not read the Cargo workspace of rust\/Cargo\.toml: cargo was not found on PATH/,
        );
        await expect(graph).rejects.toThrow(/Install a Rust toolchain or put cargo on PATH/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails graph creation with cargo's message when a workspace cannot be read",
    async () => {
      const graph = loadFixtureGraph("two-workspaces", {
        files: { "tools/Cargo.toml": (manifest) => `${manifest}\nnot toml\n` },
      });

      // The root workspace is read, but the graph is not created without tools.
      await expect(graph).rejects.toThrow(GraphCreationError);
      await expect(graph).rejects.toThrow(
        /`cargo metadata` failed for the Cargo workspace of tools\/Cargo\.toml/,
      );
      await expect(graph).rejects.toThrow(/key with no value/);
      await expect(graph).rejects.toThrow(
        /add its path to "exclude" on the @convesoft\/nx-rust entry/,
      );
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails graph creation for a crate inside a workspace folder that is no member",
    async () => {
      const loading = loadFixtureGraph("subfolder-workspace", {
        files: { "rust/stray/Cargo.toml": crateManifest("stray"), "rust/stray/src/lib.rs": "" },
      });

      await expect(loading).rejects.toThrow(/the Cargo workspace of rust\/stray\/Cargo\.toml/);
      await expect(loading).rejects.toThrow(/believes it's in a workspace when it's not/);
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails graph creation when the report of a path dependency fails",
    async () => {
      const loading = loadFixtureGraph("vendored-crate", {
        files: { "vendor/lexer/Cargo.toml": null },
      });

      await expect(loading).rejects.toThrow(
        /`cargo metadata` failed for vendor\/lexer\/Cargo\.toml, a path dependency of vendor\/parser\/Cargo\.toml that has no project of its own/,
      );
    },
    HARNESS_TIMEOUT,
  );

  describe("of a path dependency that cargo builds but does not report", () => {
    // shared lists no members, so cargo builds model for server but refuses
    // to report it, and .nxignore keeps shared from Nx, so model has no
    // project. Reading model's report would lead on to lexer.
    const unreported: FileChanges = {
      "shared/Cargo.toml": (manifest) => manifest.replace('members = ["crates/*"]', "members = []"),
      "shared/crates/model/Cargo.toml": (manifest) =>
        `${manifest}\n[dependencies]\nlexer = { path = "../../../extra/lexer" }\n`,
      "extra/lexer/Cargo.toml": crateManifest("lexer"),
      "extra/lexer/src/lib.rs": "",
      ".nxignore": "shared/\nextra/\n",
    };
    const toolchains: [string, FileChanges][] = [["the default cargo", {}]];
    if (pinnedToolchainAvailable()) {
      toolchains.push([
        `cargo ${pinnedToolchain}`,
        { "backend/rust-toolchain.toml": `[toolchain]\nchannel = "${pinnedToolchain}"\n` },
      ]);
    }
    /** model's manifest with `package.workspace` naming `folder`. */
    const pointing = (folder: string): FileChanges => ({
      "shared/crates/model/Cargo.toml": (manifest) =>
        manifest.replace('edition = "2024"\n', `edition = "2024"\nworkspace = "${folder}"\n`),
    });
    // Each reason that cargo checks only for the crate it reports, with what
    // gives it on top of `unreported` and cargo's message. A package.workspace takes precedence
    // over shared's folder.
    const reasons: [string, FileChanges, string][] = [
      [
        "no member of the workspace whose folder holds it",
        {},
        "current package believes it's in a workspace when it's not",
      ],
      [
        "naming a manifest without [workspace] in package.workspace",
        {
          ...pointing("../../../extra/plain"),
          "extra/plain/Cargo.toml": crateManifest("plain"),
          "extra/plain/src/lib.rs": "",
        },
        "error: root of a workspace inferred but wasn't a root: ",
      ],
      [
        "naming a missing folder in package.workspace",
        pointing("../../../extra/missing"),
        "error: failed to read `",
      ],
    ];
    const cases = reasons.flatMap(([reason, files, message]) =>
      toolchains.map(
        ([toolchain, pinned]) => [reason, toolchain, { ...files, ...pinned }, message] as const,
      ),
    );

    // @mara verifies REQ-DEPENDENCY-EDGES
    // @mara verifies REQ-DIAGNOSTICS
    it.each(cases)(
      "goes on with a warning and does not follow the crates behind it, %s, with %s",
      async (_reason, _toolchain, files, message) => {
        const workspace = FixtureWorkspace.create("cross-workspace-path", unreported, files);
        try {
          const graph = await workspace.graph();
          const calls = workspace.cargoCalls();
          const shown = await workspace.nx(["show", "projects"], {
            CARGO_TERM_COLOR: "always",
            CARGO_TERM_HYPERLINKS: "true",
          });

          expect(Object.keys(graph.projects).sort()).toEqual(["backend", "server"]);
          expect(calls).toEqual([
            workspaceCall("backend"),
            metadataCall("backend", "shared/crates/model/Cargo.toml"),
          ]);
          // Graph creation prints the warning once, and the executor again at
          // the start of a task of server, which builds model all the same:
          // after the task's header, below what graph creation printed.
          const task = await runNx(workspace, ["run", "server:check"]);
          const printed = withoutColours(shown.output);
          const ofTask = task.output.slice(task.output.indexOf("> nx run server:check"));
          const first =
            "nx-rust: `cargo metadata` failed for shared/crates/model/Cargo.toml, a path dependency of backend/crates/server/Cargo.toml that has no project of its own";
          expect(shown.status).toBe(0);
          expect(printed.split(first)).toHaveLength(2);
          expect({
            status: task.status,
            header: task.output.includes("> nx run server:check"),
          }).toEqual({
            status: 0,
            header: true,
          });
          for (const text of [
            first,
            message,
            "so it does not follow the crates that this crate depends on by path: the crates that use it take only its own folder into their cache keys, and a change in a crate behind it can leave their keys unchanged.",
            "To have those crates followed, fix what cargo reports, so that `cargo metadata --no-deps --manifest-path shared/crates/model/Cargo.toml` succeeds in backend, or declare their files with fileInputs in the [package.metadata.nx] or [workspace.metadata.nx] table of the crates that use it.",
          ]) {
            expect(printed).toContain(text);
            expect(ofTask).toContain(text);
          }
        } finally {
          workspace.remove();
        }
      },
      HARNESS_TIMEOUT,
    );

    it(
      "fails graph creation when its report fails for another reason",
      async () => {
        // With shared's members kept, model's report reads lexer's manifest,
        // which cargo rejects, as it does when it builds server.
        const loading = loadFixtureGraph("cross-workspace-path", {
          files: {
            ...unreported,
            "shared/Cargo.toml": (manifest) => manifest,
            "extra/lexer/Cargo.toml": "[package\n",
          },
        });

        await expect(loading).rejects.toThrow(
          /`cargo metadata` failed for shared\/crates\/model\/Cargo\.toml, a path dependency of backend\/crates\/server\/Cargo\.toml that has no project of its own/,
        );
        await expect(loading).rejects.toThrow(/extra\/lexer\/Cargo\.toml/);
        await expect(loading).rejects.toThrow(
          "Fix what cargo reports, so that `cargo metadata --no-deps --manifest-path shared/crates/model/Cargo.toml` succeeds in backend.",
        );
      },
      HARNESS_TIMEOUT,
    );

    it(
      "fails graph creation when the workspace whose folder holds it lists a missing member",
      async () => {
        // Cargo builds model for server all the same, but gives the message
        // that it also gives where the missing member is one that model
        // depends on, which it does not build.
        const loading = loadFixtureGraph("cross-workspace-path", {
          files: {
            ...unreported,
            "shared/Cargo.toml": (manifest) =>
              manifest.replace('members = ["crates/*"]', 'members = ["crates/*", "missing"]'),
          },
        });

        await expect(loading).rejects.toThrow(
          /`cargo metadata` failed for shared\/crates\/model\/Cargo\.toml, a path dependency of backend\/crates\/server\/Cargo\.toml that has no project of its own/,
        );
        await expect(loading).rejects.toThrow("failed to load manifest for workspace member");
        await expect(loading).rejects.toThrow(
          "Fix what cargo reports, so that `cargo metadata --no-deps --manifest-path shared/crates/model/Cargo.toml` succeeds in backend.",
        );
      },
      HARNESS_TIMEOUT,
    );

    /**
     * server depends on extra/z, which depends on extra/x, and Nx sees
     * neither: cargo reads x only for z's build and for x's own report.
     */
    const behindAnother = (x: string): FileChanges => ({
      "backend/crates/server/Cargo.toml": (manifest) =>
        `${manifest}z = { path = "../../../extra/z" }\n`,
      "extra/z/Cargo.toml": `${crateManifest("z")}\n[dependencies]\nx = { path = "../x" }\n`,
      "extra/z/src/lib.rs": "",
      "extra/x/Cargo.toml": x,
      "extra/x/src/lib.rs": "",
      "extra/plain/Cargo.toml": crateManifest("plain"),
      "extra/plain/src/lib.rs": "",
      ".nxignore": "extra/\n",
    });
    const inheriting = (folder: string) =>
      `[package]\nname = "x"\nversion.workspace = true\nedition = "2024"\nworkspace = "${folder}"\n`;

    it.each([
      [
        "a manifest without [workspace]",
        "../plain",
        "root of a workspace inferred but wasn't a root",
      ],
      ["a missing folder", "../missing", "failed to read `"],
    ])(
      "fails graph creation when cargo gives that reason only as the cause of a manifest it rejects, as for a crate that takes a key from %s",
      async (_target, folder, cause) => {
        // Cargo cannot build z with x either.
        const loading = loadFixtureGraph("cross-workspace-path", {
          files: behindAnother(inheriting(folder)),
        });

        await expect(loading).rejects.toThrow(
          /`cargo metadata` failed for extra\/x\/Cargo\.toml, a path dependency of extra\/z\/Cargo\.toml that has no project of its own/,
        );
        await expect(loading).rejects.toThrow(/error: failed to parse manifest at/);
        await expect(loading).rejects.toThrow(cause);
      },
      HARNESS_TIMEOUT,
    );

    // Root reads every file, so the case needs another user.
    (process.getuid?.() === 0 ? describe.skip : describe)(
      "where cargo cannot read a manifest",
      () => {
        it(
          "fails graph creation when cargo cannot read the crate's own manifest",
          async () => {
            const workspace = FixtureWorkspace.create(
              "cross-workspace-path",
              behindAnother(crateManifest("x")),
            );
            const manifest = join(workspace.root, "extra/x/Cargo.toml");
            try {
              chmodSync(manifest, 0o000);
              const loading = workspace.graph();

              await expect(loading).rejects.toThrow(
                /`cargo metadata` failed for extra\/x\/Cargo\.toml, a path dependency of extra\/z\/Cargo\.toml that has no project of its own/,
              );
              await expect(loading).rejects.toThrow(`error: failed to read \`${manifest}\``);
            } finally {
              chmodSync(manifest, 0o644);
              workspace.remove();
            }
          },
          HARNESS_TIMEOUT,
        );
      },
    );
  });
});

// These call the plugin in this process, with the cargo wrapper of a fixture
// copy first on PATH.
describe("discovery in the plugin", () => {
  let workspace: FixtureWorkspace | undefined;
  let savedEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnvironment = process.env;
  });

  afterEach(() => {
    process.env = savedEnvironment;
    workspace?.remove();
    workspace = undefined;
  });

  function copy(fixture: FixtureName, files?: FileChanges): FixtureWorkspace {
    workspace = FixtureWorkspace.create(fixture, files);
    process.env = workspace.cargo.environment(testEnvironment());
    return workspace;
  }

  // @mara verifies ADR-NO-METADATA-CACHE
  it(
    "requests the reports afresh for every graph computation and shares them with createDependencies",
    async () => {
      const { root } = copy("two-workspaces");
      const manifests = manifestsIn(root);
      const entry = loadEntry();

      await entry.createNodes[1](manifests, undefined, nodesContext(root));
      const first = registrationOf(entry).graphForDependencies(root).discovery;
      await entry.createNodes[1](manifests, undefined, nodesContext(root));
      const second = registrationOf(entry).graphForDependencies(root).discovery;

      expect(first.workspaces.map((found) => found.root)).toEqual([".", "tools"]);
      expect(second).not.toBe(first);
      // Graph creation reports separate workspaces at the same time, so the
      // order in which their calls reach the log is not fixed.
      const calls = workspace.cargoCalls();
      expect(sortedByJson(calls.slice(0, 2))).toEqual(
        sortedByJson([workspaceCall("."), workspaceCall("tools")]),
      );
      expect(sortedByJson(calls.slice(2))).toEqual(sortedByJson(calls.slice(0, 2)));
    },
    HARNESS_TIMEOUT,
  );

  it(
    "adds no error of its own in createDependencies when createNodes failed",
    async () => {
      const { root } = copy("subfolder-workspace", {
        "rust/Cargo.toml": (manifest) => `${manifest}\nnot toml\n`,
      });
      const entry = loadEntry();

      await expect(
        entry.createNodes[1](manifestsIn(root), undefined, nodesContext(root)),
      ).rejects.toThrow(/rust\/Cargo\.toml/);

      expect(registrationOf(entry).graphForDependencies(root)).toBeUndefined();
      expect(await entry.createDependencies(undefined, dependenciesContext(root))).toEqual([]);
    },
    HARNESS_TIMEOUT,
  );
});

// Two entries of the plugin in nx.json, with include filters that split the
// manifests between them, through real Nx with and without plugin isolation.
// The probe stands in for the plugin and records what each entry's
// createDependencies sees.
describe.each([
  ["in plugin workers", "true"],
  ["in one process", "false"],
])("two plugin entries %s", (_mode, isolation) => {
  let workspace: FixtureWorkspace | undefined;

  afterEach(() => {
    workspace?.remove();
    workspace = undefined;
  });

  /** Builds the graph with one probe entry per `include` list and returns what the entries saw. */
  async function graphWithEntries(
    fixture: FixtureName,
    includes: string[][],
  ): Promise<{ seen: ProbeRecord[]; calls: CargoCall[] }> {
    workspace = FixtureWorkspace.create(fixture, {
      "nx.json": JSON.stringify({
        plugins: includes.map((include) => ({ plugin: discoveryProbeEntry, include })),
      }),
    });
    const log = join(dirname(workspace.root), "probe.jsonl");
    await workspace.graph({ NX_ISOLATE_PLUGINS: isolation, DISCOVERY_PROBE_LOG: log });
    const seen = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as ProbeRecord);
    return { seen: sortedByJson(seen), calls: sortedByJson(workspace.cargoCalls()) };
  }

  it(
    "gives each entry's createDependencies what its own createNodes discovered",
    async () => {
      const { seen, calls } = await graphWithEntries("two-workspaces", [
        ["Cargo.toml", "crates/**"],
        ["tools/**"],
      ]);

      expect(seen).toEqual(
        sortedByJson([
          { workspaces: [[".", ["crates/app", "crates/util"]]], pathDependencies: [] },
          { workspaces: [["tools", ["tools", "tools/scaffold"]]], pathDependencies: [] },
        ]),
      );
      expect(calls).toEqual(sortedByJson([workspaceCall("."), workspaceCall("tools")]));
    },
    HARNESS_TIMEOUT,
  );

  it(
    "reads a workspace whose manifests the entries split once per process",
    async () => {
      const { seen, calls } = await graphWithEntries("subfolder-workspace", [
        ["rust/Cargo.toml"],
        ["rust/crates/**"],
      ]);

      expect(seen).toEqual(
        sortedByJson([
          { workspaces: [["rust", []]], pathDependencies: [] },
          {
            workspaces: [
              [
                "rust",
                [
                  "rust/crates/api",
                  "rust/crates/codegen",
                  "rust/crates/model",
                  "rust/crates/testkit",
                ],
              ],
            ],
            pathDependencies: [],
          },
        ]),
      );
      // Isolated plugin workers are separate processes, which cannot share a
      // report, and the second entry reads the workspace once more in its
      // root folder.
      expect(calls).toEqual(
        isolation === "false"
          ? [workspaceCall("rust")]
          : sortedByJson([
              workspaceCall("rust"),
              workspaceCall("rust"),
              metadataCall("rust/crates/api", "rust/crates/api/Cargo.toml"),
            ]),
      );
    },
    HARNESS_TIMEOUT,
  );
});

/** An entry of the plugin as Nx loads it: a copy of the module's properties. */
function loadEntry(): typeof plugin {
  return { ...plugin };
}

function sortedByJson<T>(values: T[]): T[] {
  return [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** Changes to two-workspaces that add `xtask`, a crate outside every workspace. */
const standaloneXtask: FileChanges = {
  // Its own empty [workspace] keeps it out of the root workspace around it.
  "xtask/Cargo.toml": `${crateManifest("xtask")}\n[workspace]\n`,
  "xtask/src/main.rs": "fn main() {}\n",
};

function crateManifest(name: string): string {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n`;
}

/** The `Cargo.toml` files of a fixture copy, as Nx would hand them over. */
function manifestsIn(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      return path === "node_modules" || entry.name === "target" ? [] : manifestsIn(root, path);
    }
    return entry.name === "Cargo.toml" ? [path] : [];
  });
}

/**
 * Replaces the plugin's entry in a fixture copy's `nx.json`, which the
 * harness has pointed at the plugin's source, with one that has `settings`.
 */
function pluginEntry(settings: { exclude?: string[] }): (nxJson: string) => string {
  return (nxJson) => {
    const config = JSON.parse(nxJson);
    config.plugins = config.plugins.map((entry: string | { plugin: string }) => ({
      plugin: typeof entry === "string" ? entry : entry.plugin,
      ...settings,
    }));
    return JSON.stringify(config);
  };
}

function nodesContext(workspaceRoot: string): CreateNodesContext {
  return { workspaceRoot, nxJsonConfiguration: {} };
}

function dependenciesContext(workspaceRoot: string): CreateDependenciesContext {
  const fileMap = { projectFileMap: {}, nonProjectFiles: [] };
  return {
    workspaceRoot,
    nxJsonConfiguration: {},
    projects: {},
    externalNodes: {},
    fileMap,
    filesToProcess: fileMap,
  };
}
