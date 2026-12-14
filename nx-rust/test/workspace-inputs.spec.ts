import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyFileChanges,
  CacheKeyRow,
  describeCacheKeyMatrix,
  expectStatus,
  FileChanges,
  FixtureWorkspace,
  hakariSetup,
  HARNESS_TIMEOUT,
  inFixture,
  loadFixtureGraph,
  runNx,
  taskCalls,
  taskOutput,
  testEnvironment,
  withoutColours,
} from "./harness";

const routes = {
  "[patch]": '\n[patch.crates-io]\nparser = { path = "../vendor/parser" }\n',
  "[replace]": '\n[replace]\n"parser:0.1.0" = { path = "../vendor/parser" }\n',
  paths: "",
  direct: "",
};

const hiddenMembers = {
  excluded: {
    "nx.json": (text) => text.replace('"vendor/**"', '"vendor/**", "rust/crates/lib/**"'),
  },
  ignored: { ".nxignore": "rust/crates/lib/\n" },
} satisfies Record<string, FileChanges>;

const appArtifacts =
  '[lib]\ncrate-type = ["cdylib"]\n\n[package.metadata.nx]\nartifacts = ["napi", "wasm"]\n';

// Only lib uses parser. app and other have no registry or git dependencies
// that could make them possible consumers of a redirection.
function workspace(
  strategy: string,
  route: keyof typeof routes,
  hidden: keyof typeof hiddenMembers | "visible",
  command?: string,
): FileChanges {
  const runtime = command ? `runtimeInputs = ["${command}"]\n` : "";
  return {
    ...(hidden === "visible" ? {} : hiddenMembers[hidden]),
    "rust/Cargo.toml": (text) =>
      `${text}\n[workspace.metadata.nx]\nfeatureUnification = "${strategy}"\n${runtime}${routes[route]}`,
    ...(route === "paths" ? { "rust/.cargo/config.toml": 'paths = ["../vendor/parser"]\n' } : {}),
    "rust/crates/lib/Cargo.toml": (text) =>
      route === "direct" ? text : text.replace(/parser = .*/, 'parser = "0.1"'),
    "rust/crates/app/Cargo.toml": (text) => text.replace(/\[dependencies\][\s\S]*/, appArtifacts),
    "rust/crates/app/src/lib.rs": "",
    "rust/crates/other/Cargo.toml":
      '[package]\nname = "other"\nversion = "0.1.0"\nedition = "2024"\n',
    "rust/crates/other/src/lib.rs": "",
  };
}

function row(
  change: string,
  files: FileChanges,
  after: FileChanges,
  scope: "digests" | "all" | "none" = "digests",
): CacheKeyRow {
  const verdict = scope === "none" ? "must not differ" : "must differ";
  const fmt = scope === "all" ? "must differ" : "must not differ";
  return {
    change,
    fixture: "vendored-crate",
    base: {
      files,
      prepare: ({ cargo }) => {
        // A missing wasm-bindgen would give a fresh hash on every call.
        writeFileSync(
          join(cargo.binDirectory, "wasm-bindgen"),
          "#!/bin/sh\necho wasm-bindgen 0.2.0\n",
          { mode: 0o755 },
        );
      },
    },
    after: { files: after },
    keys: {
      "app:build": verdict,
      "app:check": verdict,
      "app:lint": verdict,
      "app:test": verdict,
      "app:napi-build": verdict,
      "app:wasm-build": verdict,
      "other:build": verdict,
      "other:check": verdict,
      "other:lint": verdict,
      "other:test": verdict,
      "rust:doc": verdict,
      "app:fmt-check": fmt,
      "other:fmt-check": fmt,
    },
  };
}

const source = { "vendor/parser/src/lib.rs": "// changed\n" };

const memberManifest = "rust/crates/lib/Cargo.toml";
const changeFeature: FileChanges = {
  [memberManifest]: (text) => text.replace('"small"', '"large"'),
};

function sharedFork(
  strategy: string,
  visibility: keyof typeof hiddenMembers,
  command?: string,
): FileChanges {
  return {
    ...workspace(strategy, "[patch]", visibility, command),
    [memberManifest]: (text) =>
      text.replace(/parser = .*/, 'parser = { version = "0.1", features = ["small"] }'),
    "vendor/parser/Cargo.toml": (text) => `${text}\n[features]\nsmall = []\nlarge = []\n`,
    "rust/crates/app/Cargo.toml": (text) =>
      text.replace(/lib = .*/, 'parser = "0.1"') + "\n" + appArtifacts,
  };
}

// @mara verifies REQ-INPUT-FILES
// @mara verifies REQ-DIAGNOSTICS
// @mara verifies ADR-WORKSPACE-FEATURES
it(
  "rebuilds the sibling executable with a declared ignored manifest and replays its warning",
  () =>
    inFixture(
      "vendored-crate",
      {
        ...sharedFork("workspace-build", "ignored", `cksum ${memberManifest}`),
        "rust/crates/app/Cargo.toml": (text) => text.replace(/lib = .*/, 'parser = "0.1"'),
        "rust/crates/app/src/lib.rs": null,
        "rust/crates/app/src/main.rs": 'fn main() { println!("{}", parser::name()); }\n',
        "vendor/parser/src/lib.rs": `pub fn name() -> &'static str {
        if cfg!(feature = "large") { "large" } else if cfg!(feature = "small") { "small" } else { "none" }
      }`,
      },
      async (fixture) => {
        const binary = join(fixture.root, "rust/target/debug/app");
        async function build() {
          rmSync(binary, { force: true });
          const calls = taskCalls(fixture).length;
          const result = await runNx(fixture, ["run", "app:build"], { CARGO_NET_OFFLINE: "true" });
          expectStatus(result, 0);
          expect(taskOutput(result.output, "app:build")).toContain(
            "runtimeInputs in [workspace.metadata.nx]",
          );
          return {
            ran: taskCalls(fixture).length > calls,
            feature: execFileSync(binary, { encoding: "utf8" }).trim(),
          };
        }
        expect(await build()).toEqual({ ran: true, feature: "small" });
        applyFileChanges(fixture.root, changeFeature);
        expect(await build()).toEqual({ ran: true, feature: "large" });
        expect(await build()).toEqual({ ran: false, feature: "large" });
      },
    ),
  HARNESS_TIMEOUT,
);

// Cargo builds parser and its dependency lexer for lib, but parser's own
// metadata request also loads a missing member of its workspace.
const incomplete: FileChanges = {
  "vendor/parser/Cargo.toml": (text) => `${text}\n[workspace]\nmembers = ["missing"]\n`,
};

// @mara verifies REQ-INPUT-FILES
// @mara verifies REQ-DIAGNOSTICS
// @mara verifies ADR-WORKSPACE-FEATURES
describe("incomplete dependency workspace", () => {
  const files = (
    strategy: "workspace-build" | "cargo" | "hakari",
    visibility: keyof typeof hiddenMembers | "visible",
  ) => ({
    ...workspace(strategy, "direct", visibility),
    ...(strategy === "hakari" ? hakariSetup("rust") : {}),
    ...incomplete,
  });
  function checkWorkspace(fixture: FixtureWorkspace) {
    execFileSync("cargo", ["check", "--offline", "--workspace"], {
      cwd: join(fixture.root, "rust"),
      env: testEnvironment(),
      stdio: "pipe",
    });
  }

  it(
    "keeps the metadata error for a visible consumer",
    () =>
      inFixture("vendored-crate", files("workspace-build", "visible"), async (fixture) => {
        checkWorkspace(fixture);
        await expect(fixture.graph()).rejects.toThrow(
          /vendor\/parser\/Cargo.toml.*rust\/crates\/lib\/Cargo.toml/,
        );
      }),
    HARNESS_TIMEOUT,
  );

  it.each([
    ["workspace-build", "excluded"],
    ["workspace-build", "ignored"],
    ["cargo", "excluded"],
    ["hakari", "excluded"],
  ] as const)(
    "warns once and disables caching for workspace inputs under %s when lib is %s",
    (strategy, visibility) =>
      inFixture("vendored-crate", files(strategy, visibility), async (fixture) => {
        checkWorkspace(fixture);
        const {
          graph: { projects },
          output,
        } = await fixture.graphWithOutput();
        expect(projects.lib).toBeUndefined();
        expect(projects.app.metadata.cargo.featureUnification).toBe(
          strategy === "cargo" ? "cargo" : "workspace-build",
        );
        const warnings: string[] = projects.rust.metadata.cargo.warnings;
        const failures = warnings.filter((message) =>
          message.includes("failed to load manifest for workspace member"),
        );
        expect(failures).toHaveLength(1);
        const [warning] = failures;
        expect(warning).toContain("vendor/parser/Cargo.toml");
        expect(warning).toContain("uncached");
        expect(warning).toContain(
          "cargo metadata --no-deps --manifest-path '../vendor/parser/Cargo.toml'",
        );
        expect(withoutColours(output).split(warning)).toHaveLength(2);
        for (const project of Object.values(projects)) {
          expect(project.metadata.cargo.warnings).toContain(warning);
        }
        for (const project of [projects.app, projects.other]) {
          for (const name of ["build", "check", "test", "lint"]) {
            expect(project.targets[name].cache).toBe(false);
          }
          expect(project.targets["fmt-check"].cache).toBe(true);
        }
        expect(projects.app.targets["napi-build"].cache).toBe(false);
        expect(projects.app.targets["wasm-build"].cache).toBe(false);
        expect(projects.app.targets.build.inputs).toContain("{workspaceRoot}/vendor/parser/**/*");
        expect(projects.rust.targets.doc.cache).toBe(false);
        expect(projects.rust.targets.doc.metadata.cargo.uncached).toContain("vendor/parser");
      }),
    HARNESS_TIMEOUT,
  );
});

// @mara verifies REQ-DIAGNOSTICS
it(
  "fails when Nx supplies the broken workspace itself",
  async () => {
    const graph = loadFixtureGraph("vendored-crate", {
      files: {
        ...hiddenMembers.ignored,
        ...incomplete,
        "nx.json": (text) => text.replace('"vendor/**"', '"vendor/lexer/**"'),
      },
    });
    await expect(graph).rejects.toThrow("the Cargo workspace of vendor/parser/Cargo.toml");
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-INPUT-FILES
it(
  "limits the fallback to workspaces that use the unreported crate",
  async () => {
    const { projects } = await loadFixtureGraph("vendored-crate", {
      files: {
        ...workspace("cargo", "direct", "excluded"),
        "vendor/Cargo.toml": "[workspace]\nmembers = []\n",
        "tools/Cargo.toml": '[package]\nname = "tools"\nversion = "0.1.0"\nedition = "2024"\n',
        "tools/src/lib.rs": "",
      },
    });
    expect(projects.app.targets.check.cache).toBe(false);
    expect(projects.rust.targets.doc.cache).toBe(false);
    expect(projects.tools.targets.check.cache).toBe(true);
    expect(projects.tools.targets.doc.cache).toBe(true);
    expect(projects.tools.metadata.cargo.warnings ?? []).toEqual([]);
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-DIAGNOSTICS
it(
  "keeps the error when a project reaches the dependency through an ignored member",
  async () => {
    const graph = loadFixtureGraph("vendored-crate", {
      files: { ...hiddenMembers.ignored, ...incomplete },
    });
    await expect(graph).rejects.toThrow("failed to load manifest for workspace member");
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-INPUT-FILES
it(
  "reruns doc after a change outside the unreported dependency's folder",
  async () => {
    const fixture = FixtureWorkspace.create(
      "vendored-crate",
      { ".nxignore": "rust/crates/\n" },
      incomplete,
    );
    try {
      const doc = () => runNx(fixture, ["run", "rust:doc"]);
      expectStatus(await doc(), 0);
      writeFileSync(
        join(fixture.root, "vendor/lexer/src/lib.rs"),
        'compile_error!("lexer changed");\n',
      );
      const changed = await doc();
      expectStatus(changed, 1);
      expect(changed.output).toContain("lexer changed");
    } finally {
      fixture.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-INPUT-FILES
it(
  "warns the workspace about an indirect failure when no member has a project",
  async () => {
    const { projects } = await loadFixtureGraph("vendored-crate", {
      files: {
        ".nxignore": "rust/crates/\n",
        "vendor/lexer/Cargo.toml": (text) => `${text}\n[workspace]\nmembers = ["missing"]\n`,
      },
    });
    expect(Object.keys(projects)).toEqual(["rust"]);
    expect(projects.rust.targets.doc.cache).toBe(false);
    expect(projects.rust.metadata.cargo.warnings).toContainEqual(
      expect.stringContaining("vendor/lexer/Cargo.toml"),
    );
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-DIAGNOSTICS
it.each([memberManifest, "rust/crates/lib/"])(
  "groups source and feature risks for a path dependency when Nx ignores %s",
  (ignored) =>
    inFixture("vendored-crate", { ".nxignore": ignored + "\n" }, async (fixture) => {
      const {
        graph: { projects },
        output,
      } = await fixture.graphWithOutput();
      const warnings = projects.app.metadata.cargo.warnings;
      expect(warnings).toEqual([expect.stringContaining(memberManifest)]);
      expect(warnings[0]).toContain("features");
      expect(warnings[0]).toContain("source files");
      expect(warnings[0]).toContain("Stop ignoring rust/crates/lib,");
      expect(projects.rust.metadata.cargo.warnings).toEqual(warnings);
      expect(withoutColours(output).split(warnings[0])).toHaveLength(2);
    }),
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-DIAGNOSTICS
it(
  "leaves an ignored member to the Hakari drift check",
  async () => {
    const { projects } = await loadFixtureGraph("vendored-crate", {
      files: { ...sharedFork("hakari", "ignored"), ...hakariSetup("rust") },
    });
    expect(projects.app.metadata.cargo.featureUnification).toBe("hakari");
    for (const project of Object.values(projects)) {
      expect(project.metadata.cargo.warnings ?? []).toEqual([]);
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-INPUT-FILES
// @mara verifies ADR-WORKSPACE-FEATURES
describe("workspace inputs under workspace-build and cargo", () => {
  const strategy = "workspace-build";

  // Verify the cargo strategy shares the same workspace input rules as workspace-build.
  describeCacheKeyMatrix("cargo strategy parity", [
    row("cargo: excluded member, [patch]", workspace("cargo", "[patch]", "excluded"), source),
    row("cargo: ignored member manifest", sharedFork("cargo", "ignored"), changeFeature, "none"),
  ]);

  describeCacheKeyMatrix("a member requests another feature of a shared fork", [
    row("excluded but visible", sharedFork(strategy, "excluded"), changeFeature, "all"),
    row("ignored without a declaration", sharedFork(strategy, "ignored"), changeFeature, "none"),
    row(
      "covered by a workspace command",
      sharedFork(strategy, "ignored", `cksum ${memberManifest}`),
      changeFeature,
      "all",
    ),
  ]);

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "warns every project once about an ignored member manifest",
    () =>
      inFixture("vendored-crate", sharedFork(strategy, "ignored"), async (fixture) => {
        const {
          graph: { projects },
          output,
        } = await fixture.graphWithOutput();
        expect(Object.keys(projects).sort()).toEqual(["app", "other", "rust"]);
        const warnings: string[] = projects.rust.metadata.cargo.warnings;
        expect(warnings).toEqual([expect.stringContaining(memberManifest)]);
        expect(warnings[0]).toContain("features");
        expect(warnings[0]).toContain(
          "runtimeInputs in [workspace.metadata.nx] of rust/Cargo.toml",
        );
        for (const project of Object.values(projects)) {
          expect(project.metadata.cargo.warnings).toEqual(warnings);
        }
        expect(withoutColours(output).split(warnings[0])).toHaveLength(2);
      }),
    HARNESS_TIMEOUT,
  );

  describeCacheKeyMatrix("only a member without a project uses parser", [
    ...(
      [
        ["excluded", "[patch]"],
        ["excluded", "[replace]"],
        ["excluded", "paths"],
        ["excluded", "direct"],
        ["ignored", "[patch]"],
        ["ignored", "direct"],
      ] as const
    ).map(([hidden, route]) =>
      row(`${hidden} member, ${route}`, workspace(strategy, route, hidden), source),
    ),
    row("the direct dependency's own path dependency", workspace(strategy, "direct", "excluded"), {
      "vendor/lexer/src/lib.rs": "// changed\n",
    }),
    row(
      "the fork requests a different feature of another member",
      {
        ...workspace(strategy, "[patch]", "excluded"),
        "rust/crates/other/Cargo.toml":
          '[package]\nname = "other"\nversion = "0.1.0"\nedition = "2024"\n[features]\nsmall = []\nlarge = []\n',
        "vendor/parser/Cargo.toml": (text) =>
          `${text}\nother = { path = "../../rust/crates/other", features = ["small"] }\n`,
      },
      { "vendor/parser/Cargo.toml": (text) => text.replace('"small"', '"large"') },
    ),
  ]);

  const ignored = { ".gitignore": "target/\nvendor/parser/\n" };
  const outside = {
    "rust/crates/lib/Cargo.toml": (text: string) =>
      text.replace("../../../vendor/parser", "../../../../parser"),
    "../parser/Cargo.toml": '[package]\nname = "parser"\nversion = "0.1.0"\nedition = "2024"\n',
    "../parser/src/lib.rs": "",
  };

  // @mara verifies REQ-DIAGNOSTICS
  it(
    "reports an ignored fork used only by an excluded member once for all affected projects",
    async () => {
      const fixture = FixtureWorkspace.create(
        "vendored-crate",
        workspace(strategy, "[patch]", "excluded"),
        ignored,
      );
      try {
        const { graph, output } = await fixture.graphWithOutput();
        expect(Object.keys(graph.projects).sort()).toEqual(["app", "other", "rust"]);
        const warnings = graph.projects.app.metadata.cargo.warnings;
        expect(warnings).toEqual([
          expect.stringContaining("runtimeInputs in [workspace.metadata.nx] of rust/Cargo.toml"),
        ]);
        expect(graph.projects.other.metadata.cargo.warnings).toEqual(warnings);
        expect(graph.projects.rust.metadata.cargo.warnings).toEqual(warnings);
        expect(withoutColours(output).split(warnings[0])).toHaveLength(2);
      } finally {
        fixture.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-DIAGNOSTICS
  describeCacheKeyMatrix("files Nx cannot see", [
    ...[false, true].map((includeSource): CacheKeyRow => ({
      change: includeSource
        ? "the command covers the member's source too"
        : "the command covers only the member manifest",
      fixture: "vendored-crate",
      base: {
        files: {
          ...hiddenMembers.ignored,
          "rust/Cargo.toml": (text) =>
            `${text}\n[workspace.metadata.nx]\nfeatureUnification = "${strategy}"\nruntimeInputs = ["cksum ${memberManifest}${includeSource ? " rust/crates/lib/src/lib.rs" : ""}"]\n`,
        },
      },
      after: { files: { "rust/crates/lib/src/lib.rs": "// changed\n" } },
      keys: {
        "app:build": includeSource ? "must differ" : "must not differ",
        "app:test": includeSource ? "must differ" : "must not differ",
      },
    })),
    row(
      "the ignored fork alone",
      { ...workspace(strategy, "[patch]", "excluded"), ...ignored },
      source,
      "none",
    ),
    row(
      "the ignored fork's own command",
      {
        ...workspace(strategy, "[patch]", "excluded"),
        ...ignored,
        "vendor/parser/Cargo.toml": (text) =>
          `${text}\n[package.metadata.nx]\nruntimeInputs = ["cksum vendor/parser/src/lib.rs"]\n`,
      },
      source,
    ),
    row(
      "the workspace command covers the ignored fork",
      {
        ...workspace(strategy, "[patch]", "excluded", "cksum vendor/parser/src/lib.rs"),
        ...ignored,
      },
      source,
      "all",
    ),
    row(
      "the workspace command covers a path outside the repository",
      {
        ...workspace(strategy, "direct", "ignored", "cksum ../parser/src/lib.rs"),
        ...outside,
      },
      { "../parser/src/lib.rs": "// changed\n" },
      "all",
    ),
  ]);
});

// @mara verifies REQ-DIAGNOSTICS
it(
  "points to the workspace doc target when no member has a project",
  async () => {
    const fixture = FixtureWorkspace.create("vendored-crate", {
      ".nxignore": "rust/crates/\nvendor/parser/\n",
    });
    try {
      const { projects } = await fixture.graph();
      expect(Object.keys(projects)).toEqual(["rust"]);
      expect(projects.rust.metadata.cargo.warnings).toContainEqual(
        expect.stringContaining(
          "Stop ignoring rust/crates/lib, or add a runtime input to the workspace's doc target",
        ),
      );
      expect(projects.rust.metadata.cargo.warnings).toContainEqual(
        expect.stringContaining(
          "Stop ignoring vendor/parser, or add a runtime input to the workspace's doc target",
        ),
      );
    } finally {
      fixture.remove();
    }
  },
  HARNESS_TIMEOUT,
);

describeCacheKeyMatrix("workspace input controls", [
  {
    change: "the doc command covers an ignored member when no member has a project",
    fixture: "vendored-crate",
    base: {
      files: {
        ...sharedFork("workspace-build", "ignored"),
        ".nxignore": "rust/crates/\n",
        "rust/Cargo.toml": (text) =>
          `${text}${routes["[patch]"]}\n[workspace.metadata.nx.project.targets.doc]\ninputs = ["...", { runtime = "cksum ${memberManifest}" }]\n`,
      },
    },
    after: { files: changeFeature },
    keys: { "rust:doc": "must differ" },
  },
  {
    change: "the doc command covers an ignored dependency when no member has a project",
    fixture: "vendored-crate",
    base: {
      files: {
        ".nxignore": "rust/crates/\nvendor/parser/\n",
        "rust/Cargo.toml": (text) =>
          `${text}\n[workspace.metadata.nx.project.targets.doc]\ninputs = ["...", { runtime = "cksum vendor/parser/src/lib.rs" }]\n`,
      },
    },
    after: { files: source },
    keys: { "rust:doc": "must differ" },
  },
  row(
    "an unused patch when no member reaches a registry or git dependency",
    {
      ...workspace("workspace-build", "[patch]", "ignored"),
      "rust/crates/lib/Cargo.toml": (text) => text.replace(/parser = .*/, ""),
    },
    source,
    "none",
  ),
  row(
    "hakari leaves unrelated crates alone",
    {
      ...workspace("hakari", "[patch]", "excluded"),
      ...hakariSetup("rust"),
    },
    source,
    "none",
  ),
]);

// @mara verifies REQ-DIAGNOSTICS
it.each([
  ["hakari", hakariSetup("rust")],
  ["no lockfile task", { ".nxignore": "rust/Cargo.toml\n" }],
] as const)(
  "keeps a path warning local with %s",
  async (_, files) => {
    const fixture = FixtureWorkspace.create("vendored-crate", files, {
      ".gitignore": "target/\nvendor/parser/\n",
    });
    try {
      const { projects } = await fixture.graph();
      expect(projects.lib.metadata.cargo.warnings).toContainEqual(
        expect.stringContaining(
          "runtimeInputs in [package.metadata.nx] of rust/crates/lib/Cargo.toml",
        ),
      );
      for (const project of Object.values(projects).filter((project) => project !== projects.lib)) {
        expect(project.metadata.cargo.warnings ?? []).not.toContainEqual(
          expect.stringContaining("vendor/parser"),
        );
      }
    } finally {
      fixture.remove();
    }
  },
  HARNESS_TIMEOUT,
);
