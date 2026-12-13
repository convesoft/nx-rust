import {
  type FileChanges,
  HARNESS_TIMEOUT,
  nxRelease,
  pluginEntry,
  registryCalls,
  removeSharedRegistry,
  uploadNames,
  withPublishCopy,
} from "./harness";

afterAll(removeSharedRegistry);

const target = "pub-base:nx-release-publish";
const cached = {
  "rust/crates/base/project.json": JSON.stringify({
    name: "pub-base",
    targets: { "nx-release-publish": { cache: true } },
  }),
};

// @mara verifies REQ-RELEASE
it(
  "publishes the same version to both default registries without an override",
  async () => {
    await withPublishCopy({}, async (copy) => {
      const graph = await copy.workspace.graph(copy.env);
      expect(graph.projects["pub-base"].targets?.["nx-release-publish"].cache).toBe(false);
      for (const registry of ["nx-rust-test", "beta"]) {
        const result = await copy.workspace.nx(["run", target], {
          ...copy.env,
          CARGO_REGISTRY_DEFAULT: registry,
        });
        expect(result).toMatchObject({ status: 0 });
      }
      expect(uploadNames(copy)).toEqual(["nx-rust-test:pub-base@0.1.0", "beta:pub-base@0.1.0"]);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it.each(["true", "false"])(
  "rejects caching before any release upload with NX_BATCH_MODE=%s",
  async (NX_BATCH_MODE) => {
    await withPublishCopy({ files: cached }, async (copy) => {
      const result = await nxRelease(copy, ["publish"], {
        NX_BATCH_MODE,
        NX_CACHE_DIRECTORY: ".nx/cache",
      });
      expect(result).toMatchObject({ status: 1 });
      expect(result.output).toContain(target);
      expect(result.output).toContain("skip the upload");
      expect(result.output).toContain('Remove "cache": true');
      expect(result.output).toContain("rust/crates/base/project.json");
      expect(registryCalls(copy)).toEqual([]);
      expect(uploadNames(copy)).toEqual([]);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it.each(["true", "false"])(
  "rejects an existing publish cache hit with NX_BATCH_MODE=%s",
  async (NX_BATCH_MODE) => {
    // Seed a real Nx cache entry with inference alone, without the merged-project checks.
    const files: FileChanges = {
      ...cached,
      "nx.json": (file = "") => file.replace(JSON.stringify(pluginEntry()), '"./plugin.cjs"'),
      "plugin.cjs": `const plugin = require(${JSON.stringify(pluginEntry())});
module.exports = process.env.SEED_CACHE ? { createNodes: plugin.createNodes } : plugin;`,
    };
    await withPublishCopy({ files }, async (copy) => {
      const publish = (registry: string, seed = false) =>
        copy.workspace.nx(["run", target], {
          ...copy.env,
          NX_CACHE_DIRECTORY: ".nx/cache",
          NX_BATCH_MODE,
          CARGO_REGISTRY_DEFAULT: registry,
          SEED_CACHE: seed ? "1" : undefined,
        });
      expect(await publish("nx-rust-test", true)).toMatchObject({ status: 0 });
      copy.workspace.cargo.clear();
      const hit = await publish("beta", true);
      expect(hit).toMatchObject({ status: 0 });
      expect(hit.output).toContain("Nx read the output from the cache");
      expect(registryCalls(copy)).toEqual([]);
      expect(uploadNames(copy)).toEqual(["nx-rust-test:pub-base@0.1.0"]);

      const result = await publish("beta");
      expect(result).toMatchObject({ status: 1 });
      expect(result.output).toContain(target);
      expect(result.output).toContain('Remove "cache": true');
      expect(registryCalls(copy)).toEqual([]);
      expect(uploadNames(copy)).toEqual(["nx-rust-test:pub-base@0.1.0"]);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it.each([
  ["package", "rust/crates/base/Cargo.toml"],
  ["workspace", "rust/Cargo.toml"],
])(
  "names the merged project and the %s table that enables caching",
  async (scope, manifest) => {
    const table = `[${scope}.metadata.nx.targets.nx-release-publish]`;
    const files: FileChanges = {
      "rust/crates/base/project.json": JSON.stringify({ name: "renamed" }),
      [manifest]: (file: string | undefined) => `${file}\n${table}\ncache = true\n`,
    };
    await withPublishCopy({ files }, async (copy) => {
      const result = await copy.workspace.nx(["show", "projects"], copy.env);
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/renamed:nx-release-publish.*cache = true/);
      expect(result.output).toContain(`${table} in ${manifest}`);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it(
  "explains how to disable caching when another plugin enables it",
  async () => {
    const files: FileChanges = {
      "nx.json": (file = "") => {
        const config = JSON.parse(file);
        config.plugins.push("./other.cjs");
        return JSON.stringify(config);
      },
      "other.cjs": `exports.createNodes = [
  "rust/crates/base/Cargo.toml",
  async (files) => files.map((file) => [file, { projects: {
    "rust/crates/base": { name: "pub-base", targets: { "nx-release-publish": { cache: true } } }
  } }]),
];`,
    };
    await withPublishCopy({ files }, async (copy) => {
      const result = await copy.workspace.nx(["show", "projects"], copy.env);
      expect(result.status).toBe(1);
      expect(result.output).toMatch(/pub-base:nx-release-publish.*another plugin/);
    });
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-RELEASE
it(
  "leaves a replacement executor's cache setting alone",
  async () => {
    const files = {
      "rust/crates/base/project.json": JSON.stringify({
        name: "pub-base",
        targets: { "nx-release-publish": { executor: "nx:noop", cache: true } },
      }),
    };
    await withPublishCopy({ files }, async (copy) => {
      const graph = await copy.workspace.graph(copy.env);
      expect(graph.projects["pub-base"].targets?.["nx-release-publish"]).toMatchObject({
        executor: "nx:noop",
        cache: true,
      });
    });
  },
  HARNESS_TIMEOUT,
);
