import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { testEnvironment } from "./environment";
import { placeWarmBuilds } from "./fixture-builds";

export const fixtureNames = [
  "subfolder-workspace",
  "two-workspaces",
  "standalone-crate",
  "excluded-member",
  "cross-workspace-path",
  "vendored-crate",
  "name-collision",
  "dev-dependency-cycle",
  "different-toolchains",
  "mixed-folders",
  "nested-folders",
  "crate-shapes",
  "patched-workspaces",
  "declared-files",
  "undeclared-files",
  "shared-names",
  "binary-tests",
  "batch-groups",
  "release-crates",
  "shared-executables",
  "publish-crates",
  "workspace-tests",
  "napi-addons",
  "wasm-packages",
  "affected-tests",
] as const;

export type FixtureName = (typeof fixtureNames)[number];

export const pinnedToolchain = "1.91.0";

export function pinnedToolchainAvailable(): boolean {
  if (process.env.CI) return true;
  return installedToolchains().some(({ name }) => name.startsWith(`${pinnedToolchain}-`));
}

export function pinnedToolchainBesideDefault(): boolean {
  return (
    pinnedToolchainAvailable() && defaultToolchain()?.startsWith(`${pinnedToolchain}-`) !== true
  );
}

export function installedToolchains(): { name: string; isDefault: boolean }[] {
  const result = spawnSync("rustup", ["toolchain", "list"], {
    env: testEnvironment(),
    encoding: "utf8",
  });
  if (result.status !== 0) return [];
  return result.stdout.split("\n").flatMap((line) => {
    const match = /^(\S+)(?: \(([^)]*)\))?$/.exec(line.trim());
    return match === null
      ? []
      : [{ name: match[1], isDefault: (match[2] ?? "").split(", ").includes("default") }];
  });
}

export function defaultToolchain(): string | undefined {
  return installedToolchains().find(({ isDefault }) => isDefault)?.name;
}

/** A toolchain installed besides rustup's default (`pinnedToolchain`, else `stable`). */
export function otherToolchain(): string | undefined {
  const installed = installedToolchains();
  const isDefault = (channel: string) =>
    installed.some(({ name, isDefault }) => isDefault && name.startsWith(`${channel}-`));
  const has = (channel: string) => installed.some(({ name }) => name.startsWith(`${channel}-`));
  return [pinnedToolchain, "stable"].find(
    (channel) =>
      !isDefault(channel) && (has(channel) || (process.env.CI && channel === pinnedToolchain)),
  );
}

export const fixturesDirectory = join(__dirname, "..", "fixtures");
export const pluginPackageName = "@convesoft/nx-rust";
export const pluginPackageDirectory = join(__dirname, "..", "..");
export const pluginSourceEntry = join(__dirname, "..", "..", "src", "index.ts");
export const discoveryProbeEntry = join(__dirname, "discovery-probe.ts");

export interface ProbeRecord {
  workspaces: [root: string, members: string[]][];
  pathDependencies: string[];
}

export type FileChange = string | null | ((current: string | undefined) => string | null);
export type FileChanges = Record<string, FileChange>;

export interface CopyFixtureOptions {
  plugin: string;
  files?: (FileChanges | undefined)[];
}

export function copyFixture(
  fixture: FixtureName,
  destination: string,
  options: CopyFixtureOptions,
): void {
  copyFixtureFiles(fixture, destination);
  registerPlugin(destination, options.plugin);
  placeWarmBuilds(fixture, destination);
  for (const changes of options.files ?? []) {
    applyFileChanges(destination, changes ?? {});
  }
}

const localRegistries: Partial<Record<FixtureName, { registry: string; config: string }>> = {
  "napi-addons": { registry: "registry", config: "rust/.cargo/config.toml" },
  "wasm-packages": { registry: "registry", config: "rust/.cargo/config.toml" },
};

/**
 * Copies a fixture without `target` folders or its local registry, pointing the copy's
 * Cargo config at the source fixture's read-only registry so warmed builds and Cargo's cache reuse it.
 */
export function copyFixtureFiles(fixture: FixtureName, destination: string): void {
  const source = join(fixturesDirectory, fixture);
  if (!existsSync(source)) {
    throw new Error(`There is no fixture "${fixture}" in ${fixturesDirectory}`);
  }
  const local = localRegistries[fixture];
  const registry = local === undefined ? undefined : join(source, ...local.registry.split("/"));
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => basename(path) !== "target" && path !== registry,
  });
  if (local !== undefined && registry !== undefined) {
    applyFileChanges(destination, {
      [local.config]: (text) => {
        const pointed = (text ?? "").replace(
          /^local-registry = .*$/m,
          `local-registry = ${JSON.stringify(registry)}`,
        );
        if (pointed === text) {
          throw new Error(`${local.config} of ${fixture} names no local-registry.`);
        }
        return pointed;
      },
    });
  }
}

/** Replaces an e2e project's contents with a fixture while keeping installed node_modules/package files. */
export function installFixture(
  projectDirectory: string,
  fixture: FixtureName,
  files?: FileChanges,
): void {
  const kept = new Set(["node_modules", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
  for (const entry of readdirSync(projectDirectory)) {
    if (!kept.has(entry)) {
      rmSync(join(projectDirectory, entry), { recursive: true, force: true });
    }
  }
  copyFixture(fixture, projectDirectory, { plugin: pluginPackageName, files: [files] });
}

export function applyFileChanges(root: string, changes: FileChanges): void {
  for (const [path, change] of Object.entries(changes)) {
    const file = join(root, ...path.split("/"));
    const content =
      typeof change === "function"
        ? change(existsSync(file) ? readFileSync(file, "utf8") : undefined)
        : change;
    if (content === null) {
      rmSync(file, { recursive: true, force: true });
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
}

function registerPlugin(root: string, plugin: string): void {
  const file = join(root, "nx.json");
  const nxJson = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { plugins: [pluginPackageName] };
  nxJson.plugins = (nxJson.plugins ?? []).map((entry: string | { plugin: string }) => {
    if (entry === pluginPackageName) return plugin;
    if (typeof entry === "object" && entry.plugin === pluginPackageName) {
      return { ...entry, plugin };
    }
    return entry;
  });
  writeFileSync(file, `${JSON.stringify(nxJson, null, 2)}\n`);
}
