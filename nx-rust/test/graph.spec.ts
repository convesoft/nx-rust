import {
  CargoCall,
  FileChanges,
  FixtureGraph,
  FixtureName,
  FixtureWorkspace,
  GraphCreationError,
  HARNESS_TIMEOUT,
  loadFixtureGraph,
  offlineRegistryKeyEnv,
  pinnedToolchainAvailable,
} from "./harness";

// Tests for projects, names and edges, with a real
// cargo and Nx's own graph creation, together with the cargo calls that
// creating each fixture's graph takes. How discovery reads workspaces in other
// situations, and how it fails, is checked in discovery.spec.ts.

interface ExpectedGraph {
  /**
   * The folder of each cargo call that creating the graph takes, sorted: one
   * per workspace, in its root folder, and one for each path dependency
   * without a project, from the workspace that uses it.
   */
  cargoFolders: string[];
  /** Each project's name with its folder. */
  projects: Record<string, string>;
  /** Each edge as source and target, sorted. */
  edges: [source: string, target: string][];
  /** The variables that graph creation needs, such as the index of a registry that the fixture's entries name. */
  env?: Readonly<Record<string, string>>;
}

// The edges of patched-workspaces.
const patchedEdges: [string, string][] = [
  ["api", "model"],
  ["api", "types"],
  ["harness", "model"],
  ["harness", "types"],
  ["model", "harness"],
  ["model", "types"],
  ["model", "util"],
  ["rust", "api"],
  ["rust", "harness"],
  ["rust", "model"],
  ["rust", "plain"],
  ["rust", "util"],
  ["rust", "viaw"],
  ["shared", "types"],
  ["util", "types"],
  ["viaw", "model"],
  ["viaw", "types"],
];

const expected: Record<Exclude<FixtureName, "name-collision">, ExpectedGraph> = {
  // api has a normal dependency on model, a build dependency on codegen and a
  // dev-dependency on testkit.
  "subfolder-workspace": {
    cargoFolders: ["rust"],
    projects: {
      api: "rust/crates/api",
      codegen: "rust/crates/codegen",
      model: "rust/crates/model",
      rust: "rust",
      testkit: "rust/crates/testkit",
    },
    edges: [
      ["api", "codegen"],
      ["api", "model"],
      ["api", "testkit"],
      ["rust", "api"],
      ["rust", "codegen"],
      ["rust", "model"],
      ["rust", "testkit"],
    ],
  },
  // A workspace at the root, without a root package.json or project.json, and
  // one in tools/ whose root manifest is the crate tools, which therefore is
  // the workspace project.
  "two-workspaces": {
    cargoFolders: [".", "tools"],
    projects: {
      app: "crates/app",
      "cargo-workspace": ".",
      scaffold: "tools/scaffold",
      tools: "tools",
      util: "crates/util",
    },
    edges: [
      ["app", "util"],
      ["cargo-workspace", "app"],
      ["cargo-workspace", "util"],
      ["tools", "scaffold"],
    ],
  },
  // xtask is a standalone crate: a workspace of one, without an extra project.
  "standalone-crate": {
    cargoFolders: ["rust", "tools/xtask"],
    projects: { api: "rust/crates/api", rust: "rust", xtask: "tools/xtask" },
    edges: [["rust", "api"]],
  },
  // legacy is excluded from rust/ and so a standalone crate.
  "excluded-member": {
    cargoFolders: ["rust", "rust/crates/legacy"],
    projects: { app: "rust/crates/app", legacy: "rust/crates/legacy", rust: "rust" },
    edges: [["rust", "app"]],
  },
  // model is one project, in shared/, with an edge from server in backend/.
  "cross-workspace-path": {
    cargoFolders: ["backend", "shared"],
    projects: {
      backend: "backend",
      model: "shared/crates/model",
      server: "backend/crates/server",
      shared: "shared",
    },
    edges: [
      ["backend", "server"],
      ["server", "model"],
      ["shared", "model"],
    ],
  },
  // The vendored crates are excluded, so lib has no edge to parser, and they
  // are read as path dependencies, from the workspace that uses them.
  "vendored-crate": {
    cargoFolders: ["rust", "rust", "rust"],
    projects: { app: "rust/crates/app", lib: "rust/crates/lib", rust: "rust" },
    edges: [
      ["app", "lib"],
      ["rust", "app"],
      ["rust", "lib"],
    ],
  },
  // model dev-depends on testkit, which depends on model: both edges stay.
  "dev-dependency-cycle": {
    cargoFolders: ["rust"],
    projects: { model: "rust/crates/model", rust: "rust", testkit: "rust/crates/testkit" },
    edges: [
      ["model", "testkit"],
      ["rust", "model"],
      ["rust", "testkit"],
      ["testkit", "model"],
    ],
  },
  "different-toolchains": {
    cargoFolders: ["pinned", "stable"],
    projects: {
      pinned: "pinned",
      "pinned-lib": "pinned/crates/pinned-lib",
      stable: "stable",
      "stable-lib": "stable/crates/stable-lib",
    },
    edges: [
      ["pinned", "pinned-lib"],
      ["stable", "stable-lib"],
    ],
  },
  // Nx names napi-addon after the package.json that the project.json beside
  // it makes it read, and engine after its project.json. The project.json
  // files without a name in unnamed/ and in the workspace folder leave the
  // plugin's names, which are not what Nx would derive from those folders.
  // Every edge names its ends as Nx does.
  "mixed-folders": {
    cargoFolders: ["libs/rust"],
    projects: {
      "@mixed/napi-addon": "libs/rust/crates/addon",
      cli: "libs/rust/crates/cli",
      "libs-rust": "libs/rust",
      plain: "libs/rust/crates/unnamed",
      "rust-engine": "libs/rust/crates/engine",
    },
    edges: [
      ["@mixed/napi-addon", "rust-engine"],
      ["cli", "@mixed/napi-addon"],
      ["cli", "plain"],
      ["cli", "rust-engine"],
      ["libs-rust", "@mixed/napi-addon"],
      ["libs-rust", "cli"],
      ["libs-rust", "plain"],
      ["libs-rust", "rust-engine"],
    ],
  },
  // Workspace projects keep the punctuation and case of their folders.
  "nested-folders": {
    cargoFolders: ["apps/Billing.API/rust_v2", "services/billing"],
    projects: {
      "apps-Billing.API-rust_v2": "apps/Billing.API/rust_v2",
      gateway: "apps/Billing.API/rust_v2/crates/gateway",
      invoice: "services/billing/crates/invoice",
      "services-billing": "services/billing",
    },
    edges: [
      ["apps-Billing.API-rust_v2", "gateway"],
      ["services-billing", "invoice"],
    ],
  },
  "crate-shapes": {
    cargoFolders: ["rust"],
    projects: {
      cli: "rust/crates/cli",
      "core-lib": "rust/crates/core",
      internal: "rust/crates/internal",
      perf: "rust/crates/perf",
      rust: "rust",
      server: "rust/crates/server",
    },
    edges: [
      ["cli", "core-lib"],
      ["rust", "cli"],
      ["rust", "core-lib"],
      ["rust", "internal"],
      ["rust", "perf"],
      ["rust", "server"],
      ["server", "core-lib"],
    ],
  },
  // rust's [patch] redirects model, types and fork, which has no project.
  // Every member with a registry dependency, of its own or behind a path
  // dependency, gets an edge to model and types, apart from model itself,
  // plain, which has none, and util, which model reaches through a normal
  // dependency. model reaches harness only through a dev-dependency, so
  // harness keeps its edge, which closes a cycle. fork is read from rust,
  // where the redirection applies.
  "patched-workspaces": {
    cargoFolders: ["rust", "rust", "shared"],
    projects: {
      api: "rust/crates/api",
      harness: "rust/crates/harness",
      model: "rust/crates/model",
      plain: "rust/crates/plain",
      rust: "rust",
      shared: "shared",
      types: "shared/crates/types",
      util: "rust/crates/util",
      viaw: "rust/crates/viaw",
    },
    edges: patchedEdges,
  },
  // app depends on api, which reads files outside its folder.
  "declared-files": {
    cargoFolders: ["rust"],
    projects: {
      api: "rust/crates/api",
      app: "rust/crates/app",
      other: "rust/crates/other",
      rust: "rust",
    },
    edges: [
      ["app", "api"],
      ["rust", "api"],
      ["rust", "app"],
      ["rust", "other"],
    ],
  },
  // reader depends on base; the others depend on nothing.
  "undeclared-files": {
    cargoFolders: ["rust"],
    projects: {
      base: "rust/crates/base",
      cola: "rust/crates/cola",
      colb: "rust/crates/colb",
      macros: "rust/crates/macros",
      multi: "rust/crates/multi",
      plain: "rust/crates/plain",
      reader: "rust/crates/reader",
      rust: "rust",
    },
    edges: [
      ["reader", "base"],
      ["rust", "base"],
      ["rust", "cola"],
      ["rust", "colb"],
      ["rust", "macros"],
      ["rust", "multi"],
      ["rust", "plain"],
      ["rust", "reader"],
    ],
  },
  // good depends by path on third_party/good, which the entry excludes, and
  // kit lies in crates/toolkit.
  "shared-names": {
    cargoFolders: ["rust", "rust"],
    projects: { good: "rust/crates/good", kit: "rust/crates/toolkit", rust: "rust" },
    edges: [
      ["rust", "good"],
      ["rust", "kit"],
    ],
  },
  // Each binary depends on flavour, normally and as a dev-dependency.
  "binary-tests": {
    cargoFolders: ["rust"],
    projects: {
      addon: "rust/crates/addon",
      app: "rust/crates/app",
      benched: "rust/crates/benched",
      flavour: "rust/crates/flavour",
      gated: "rust/crates/gated",
      harnessless: "rust/crates/harnessless",
      library: "rust/crates/library",
      showcase: "rust/crates/showcase",
      timed: "rust/crates/timed",
      unit: "rust/crates/unit",
      untested: "rust/crates/untested",
      rust: "rust",
    },
    edges: [
      ["app", "flavour"],
      ["benched", "flavour"],
      ["gated", "flavour"],
      ["harnessless", "flavour"],
      ["rust", "addon"],
      ["rust", "app"],
      ["rust", "benched"],
      ["rust", "flavour"],
      ["rust", "gated"],
      ["rust", "harnessless"],
      ["rust", "library"],
      ["rust", "showcase"],
      ["rust", "timed"],
      ["rust", "unit"],
      ["rust", "untested"],
      ["showcase", "flavour"],
      ["timed", "flavour"],
      ["unit", "flavour"],
      ["untested", "flavour"],
    ],
  },
  "batch-groups": {
    cargoFolders: ["rust"],
    projects: {
      base: "rust/crates/base",
      breakable: "rust/crates/breakable",
      dep: "rust/crates/dep",
      devuser: "rust/crates/devuser",
      indep: "rust/crates/indep",
      scripted: "rust/crates/scripted",
      user: "rust/crates/user",
      rust: "rust",
    },
    edges: [
      ["dep", "base"],
      ["devuser", "breakable"],
      ["rust", "base"],
      ["rust", "breakable"],
      ["rust", "dep"],
      ["rust", "devuser"],
      ["rust", "indep"],
      ["rust", "scripted"],
      ["rust", "user"],
      ["user", "breakable"],
    ],
  },
  // Every crate that names base by path has an edge to it, of every kind
  // and also without a version; registry-user's possible use through
  // [patch] is one too, and via-hidden reaches it through hidden, which has
  // no project. fork, which has no project either, is read from rust.
  "release-crates": {
    cargoFolders: ["rust", "rust", "tools"],
    projects: {
      api: "rust/crates/api",
      base: "rust/crates/base",
      "build-user": "rust/crates/build-user",
      cli: "rust/crates/cli",
      core: "rust/crates/core",
      "dev-user": "rust/crates/dev-user",
      "inherit-user": "rust/crates/inherit-user",
      "normal-user": "rust/crates/normal-user",
      "path-user": "rust/crates/path-user",
      private: "rust/crates/private",
      "registry-user": "rust/crates/registry-user",
      "renamed-user": "rust/crates/renamed-user",
      "star-user": "rust/crates/star-user",
      "target-user": "rust/crates/target-user",
      unreleased: "rust/crates/unreleased",
      "via-hidden": "rust/crates/via-hidden",
      rust: "rust",
      xtask: "tools",
    },
    edges: [
      ["api", "core"],
      ["build-user", "base"],
      ["cli", "api"],
      ["dev-user", "base"],
      ["inherit-user", "base"],
      ["normal-user", "base"],
      ["path-user", "base"],
      ["private", "base"],
      ["registry-user", "base"],
      ["renamed-user", "base"],
      ["rust", "api"],
      ["rust", "base"],
      ["rust", "build-user"],
      ["rust", "cli"],
      ["rust", "core"],
      ["rust", "dev-user"],
      ["rust", "inherit-user"],
      ["rust", "normal-user"],
      ["rust", "path-user"],
      ["rust", "private"],
      ["rust", "registry-user"],
      ["rust", "renamed-user"],
      ["rust", "star-user"],
      ["rust", "target-user"],
      ["rust", "unreleased"],
      ["rust", "via-hidden"],
      ["star-user", "base"],
      ["target-user", "base"],
      ["unreleased", "base"],
      ["via-hidden", "base"],
      ["xtask", "base"],
    ],
  },
  // Every entry names the harness registry, which cargo needs configured to
  // read the manifests; offline cargo never asks its index.
  "publish-crates": {
    cargoFolders: ["rust", "tools"],
    env: offlineRegistryKeyEnv,
    projects: {
      "pub-base": "rust/crates/base",
      "pub-core": "rust/crates/core",
      "pub-private": "rust/crates/private",
      rust: "rust",
      "pub-tool": "tools",
    },
    edges: [
      ["pub-core", "pub-base"],
      ["pub-private", "pub-base"],
      ["pub-tool", "pub-core"],
      ["rust", "pub-base"],
      ["rust", "pub-core"],
      ["rust", "pub-private"],
    ],
  },
  // alpha and beta have binaries of one name; tools is a standalone crate.
  "shared-executables": {
    cargoFolders: ["rust", "tools"],
    projects: {
      alpha: "rust/crates/alpha",
      beta: "rust/crates/beta",
      gamma: "rust/crates/gamma",
      rust: "rust",
      tools: "tools",
    },
    edges: [
      ["rust", "alpha"],
      ["rust", "beta"],
      ["rust", "gamma"],
    ],
  },
  "workspace-tests": {
    cargoFolders: ["rust"],
    projects: {
      a: "rust/crates/a",
      b: "rust/crates/b",
      c: "rust/crates/c",
      d: "rust/crates/d",
      h: "rust/crates/h",
      shared: "rust/crates/shared",
      tool: "rust/crates/tool",
      rust: "rust",
    },
    edges: [
      ["a", "shared"],
      ["b", "shared"],
      ["rust", "a"],
      ["rust", "b"],
      ["rust", "c"],
      ["rust", "d"],
      ["rust", "h"],
      ["rust", "shared"],
      ["rust", "tool"],
    ],
  },
  "affected-tests": {
    cargoFolders: ["rust"],
    projects: {
      app: "rust/crates/app",
      basics: "rust/crates/basics",
      consumer: "rust/crates/consumer",
      macros: "rust/crates/macros",
      runner: "rust/crates/runner",
      rust: "rust",
    },
    edges: [
      ["app", "basics"],
      ["app", "macros"],
      ["consumer", "runner"],
      ["runner", "basics"],
      ["rust", "app"],
      ["rust", "basics"],
      ["rust", "consumer"],
      ["rust", "macros"],
      ["rust", "runner"],
    ],
  },
  "napi-addons": {
    cargoFolders: ["rust"],
    projects: {
      "addon-a": "rust/crates/addon-a",
      "addon-b": "rust/crates/addon-b",
      consumer: "rust/crates/consumer",
      "core-napi": "rust/crates/core-napi",
      "plain-cdylib": "rust/crates/plain-cdylib",
      shared: "rust/crates/shared",
      rust: "rust",
    },
    edges: [
      ["addon-a", "core-napi"],
      ["addon-a", "shared"],
      ["addon-b", "shared"],
      ["consumer", "core-napi"],
      ["plain-cdylib", "shared"],
      ["rust", "addon-a"],
      ["rust", "addon-b"],
      ["rust", "consumer"],
      ["rust", "core-napi"],
      ["rust", "plain-cdylib"],
      ["rust", "shared"],
    ],
  },
  "wasm-packages": {
    cargoFolders: ["rust"],
    projects: {
      codec: "rust/crates/codec",
      "codec-b": "rust/crates/codec-b",
      "plain-cdylib": "rust/crates/plain-cdylib",
      shared: "rust/crates/shared",
      rust: "rust",
    },
    edges: [
      ["codec", "shared"],
      ["codec-b", "shared"],
      ["plain-cdylib", "shared"],
      ["rust", "codec"],
      ["rust", "codec-b"],
      ["rust", "plain-cdylib"],
      ["rust", "shared"],
    ],
  },
};

// Without the toolchain that it pins, cargo fails in different-toolchains/pinned.
const fixtures = (Object.keys(expected) as (keyof typeof expected)[]).filter(
  (fixture) => fixture !== "different-toolchains" || pinnedToolchainAvailable(),
);

/** Each project's name with its folder. */
function roots(graph: FixtureGraph): Record<string, string> {
  return Object.fromEntries(
    Object.entries(graph.projects).map(([name, project]) => [name, project.root]),
  );
}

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
 * The folder that each cargo call started in, in order, after checking that
 * each asks for a `cargo metadata` report without dependencies: how many
 * reports creating the graph takes and where cargo runs for each, not how
 * the arguments are spelt.
 */
function metadataFolders(calls: CargoCall[]): string[] {
  for (const call of calls) {
    expect(call.args).toEqual(expect.arrayContaining(["metadata", "--no-deps"]));
  }
  return calls.map((call) => call.cwd);
}

describe("projects and edges of each fixture", () => {
  // @mara verifies REQ-INFERRED-PROJECTS
  // @mara verifies REQ-MULTI-WORKSPACE
  // @mara verifies REQ-CROSS-WORKSPACE-DEPS
  // @mara verifies REQ-DEPENDENCY-EDGES
  // @mara verifies ADR-METADATA-NO-DEPS
  // @mara verifies ADR-ALL-DEP-KINDS
  it.each(fixtures)(
    "%s has a project per crate and per workspace, with an edge per path dependency, and reads each workspace with one cargo call",
    async (fixture) => {
      const workspace = FixtureWorkspace.create(fixture);
      try {
        const files = workspace.files();

        const graph = await workspace.graph(expected[fixture].env);

        expect(roots(graph)).toEqual(expected[fixture].projects);
        expect(edges(graph)).toEqual(expected[fixture].edges);
        expect(graph.externalNodes).toEqual({});
        expect(metadataFolders(workspace.cargoCalls()).sort()).toEqual(
          expected[fixture].cargoFolders,
        );
        // The plugin writes no file, in a crate or anywhere else.
        expect(workspace.files()).toEqual(files);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

describe("edges to crates with a project behind crates without one", () => {
  // In declared-files, app depends on api. The crates that these cases add
  // under rust/crates are members of rust that nx.json excludes: they have
  // no project, but a report.
  const excluding = (...crates: string[]) =>
    pluginEntries({ exclude: crates.map((crate) => `rust/crates/${crate}/**`) });
  const withEdges = (...added: [string, string][]) =>
    [...expected["declared-files"].edges, ...added].sort(
      (a, b) => compare(a[0], b[0]) || compare(a[1], b[1]),
    );

  it(
    "come through any number of crates without a project, with the kinds that cargo builds",
    async () => {
      // cross dev-depends on relay, which build-depends on bridge, which
      // depends on api and dev-depends on other: cargo builds api for
      // cross's tests, and no crate's dev-dependency but cross's own.
      const graph = await loadFixtureGraph("declared-files", {
        files: {
          "rust/crates/bridge/Cargo.toml": `${crateManifest("bridge")}\n[dependencies]\napi = { path = "../api" }\n\n[dev-dependencies]\nother = { path = "../other" }\n`,
          "rust/crates/bridge/src/lib.rs": "",
          "rust/crates/relay/Cargo.toml": `${crateManifest("relay")}\n[build-dependencies]\nbridge = { path = "../bridge" }\n`,
          "rust/crates/relay/src/lib.rs": "",
          "cross/Cargo.toml": `${crateManifest("cross")}\n[workspace]\n\n[dev-dependencies]\nrelay = { path = "../rust/crates/relay" }\n`,
          "cross/src/lib.rs": "",
          "nx.json": excluding("bridge", "relay"),
        },
      });

      expect(edges(graph)).toEqual(withEdges(["cross", "api"]));
    },
    HARNESS_TIMEOUT,
  );
});

describe("the workspace project at the root of the Nx workspace", () => {
  const rootPackage = (extra: object = {}) =>
    `${JSON.stringify({ name: "root-pkg", private: true, ...extra })}\n`;

  // @mara verifies REQ-WORKSPACE-PROJECT
  it.each<[string, FileChanges, string]>([
    [
      "without a root project.json, an nx key or a workspace pattern",
      { "package.json": rootPackage() },
      "cargo-workspace",
    ],
    [
      "with a root project.json that sets a name",
      { "package.json": rootPackage(), "project.json": '{ "name": "repo" }\n' },
      "repo",
    ],
    [
      "with a workspace pattern that includes the root",
      { "package.json": rootPackage(), "pnpm-workspace.yaml": "packages:\n  - .\n" },
      "root-pkg",
    ],
  ])(
    "is one project %s, named %s, that depends on every member",
    async (_situation, files, name) => {
      const graph = await loadFixtureGraph("two-workspaces", { files });

      expect(roots(graph)).toEqual({
        app: "crates/app",
        [name]: ".",
        scaffold: "tools/scaffold",
        tools: "tools",
        util: "crates/util",
      });
      expect(edges(graph)).toEqual(
        [
          ["app", "util"],
          [name, "app"],
          [name, "util"],
          ["tools", "scaffold"],
        ].sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1])),
      );
    },
    HARNESS_TIMEOUT,
  );
});

describe("name collisions", () => {
  // @mara verifies REQ-PROJECT-NAMES
  it(
    "fail graph creation for two crates with one name, naming both manifests and the remedies",
    async () => {
      const error = await loadFixtureGraph("name-collision").then(
        () => undefined,
        (failure: unknown) => failure,
      );

      expect(error).toBeInstanceOf(GraphCreationError);
      const { message, cargoCalls } = error as GraphCreationError;
      // Both workspaces are read before the names collide.
      expect(metadataFolders(cargoCalls).sort()).toEqual(["rust", "tools/api"]);
      expect(message).toContain(
        'nx-rust would give 2 projects the name "api", and Nx needs every project name to be unique',
      );
      expect(message).toContain(
        "- the crate api in rust/crates/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest, or `namePrefix` under [workspace.metadata.nx] in rust/Cargo.toml for every member of its workspace.",
      );
      // A prefix renames a standalone crate too.
      expect(message).toContain(
        "- the crate api in tools/api/Cargo.toml: set `name` under [package.metadata.nx] in that manifest, or `namePrefix` under [workspace.metadata.nx] in tools/api/Cargo.toml for every member of its workspace.",
      );
      expect(message).toContain("nx-rust never renames a project on its own.");
      expect(message).not.toContain("two entries");
      // Nx reports the duplicate first, as for projects from two entries.
      expect(message.indexOf("defined in multiple locations")).toBeLessThan(
        message.indexOf("nx-rust would give"),
      );
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-PROJECT-NAMES
  it(
    "fail graph creation for a workspace project named like a crate",
    async () => {
      const loading = loadFixtureGraph("subfolder-workspace", {
        files: {
          "rust/crates/cli/Cargo.toml": crateManifest("rust"),
          "rust/crates/cli/src/lib.rs": "",
        },
      });

      await expect(loading).rejects.toThrow('would give 2 projects the name "rust"');
      await expect(loading).rejects.toThrow(
        "- the workspace project of the Cargo workspace in rust/Cargo.toml: set `name` under [workspace.metadata.nx.project] in that manifest.",
      );
      await expect(loading).rejects.toThrow("- the crate rust in rust/crates/cli/Cargo.toml");
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-PROJECT-NAMES
  it.each([["a crate", "api"]])(
    "leave a collision of %s with a JS project to Nx's own error",
    async (_kind, name) => {
      const loading = loadFixtureGraph("subfolder-workspace", {
        files: { "web/project.json": JSON.stringify({ name }) },
      });

      await expect(loading).rejects.toThrow(GraphCreationError);
      await expect(loading).rejects.toThrow(/defined in multiple locations/);
      await expect(loading).rejects.not.toThrow(/nx-rust would give/);
    },
    HARNESS_TIMEOUT,
  );
});

/**
 * Replaces the plugin's entry in a fixture copy's `nx.json`, which the
 * harness has pointed at the plugin's source, with one entry per settings
 * object.
 */
function pluginEntries(...entries: object[]): (nxJson: string) => string {
  return (nxJson) => {
    const config = JSON.parse(nxJson);
    const [first] = config.plugins;
    const plugin = typeof first === "string" ? first : first.plugin;
    return JSON.stringify({ ...config, plugins: entries.map((entry) => ({ plugin, ...entry })) });
  };
}

function crateManifest(name: string): string {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n`;
}
