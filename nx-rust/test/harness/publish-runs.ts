import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CargoCall } from "./cargo-wrapper";
import { gitIdentityEnv, gitIn, testEnvironment } from "./environment";
import type { FileChanges } from "./fixtures";
import { type RegistryEnvOptions, SparseRegistry, withSharedRegistry } from "./sparse-registry";
import { FixtureWorkspace, withoutColours } from "./workspace";

export interface PublishCopy {
  workspace: FixtureWorkspace;
  registry: SparseRegistry;
  env: Record<string, string | undefined>;
}

export interface PublishCopyOptions {
  files?: FileChanges | ((registry: SparseRegistry) => FileChanges);
  registryEnv?: RegistryEnvOptions;
  /** Runs after `git init` and before the initial commit. */
  prepare?: (copy: PublishCopy) => void;
}

export function git(workspace: FixtureWorkspace, ...args: string[]): string {
  return gitIn(workspace.root, args);
}

/** Runs `test` in a fresh git-initialized copy of `publish-crates` with the shared registry. */
export async function withPublishCopy(
  options: PublishCopyOptions,
  test: (copy: PublishCopy) => Promise<void>,
): Promise<void> {
  await withSharedRegistry(async (registry) => {
    let workspace: FixtureWorkspace | undefined;
    try {
      workspace = FixtureWorkspace.create(
        "publish-crates",
        typeof options.files === "function" ? options.files(registry) : options.files,
      );
      const copy: PublishCopy = {
        workspace,
        registry,
        env: { ...registry.env(options.registryEnv), ...gitIdentityEnv },
      };
      git(workspace, "init", "--quiet", "--initial-branch=main");
      options.prepare?.(copy);
      git(workspace, "add", "--all");
      git(workspace, "commit", "--quiet", "--message", "The fixture");
      await test(copy);
    } finally {
      workspace?.remove();
    }
  });
}

export async function nxRelease(
  copy: PublishCopy,
  args: string[],
  extra: Record<string, string | undefined> = {},
): Promise<{ status: number | null; output: string }> {
  const { status, output } = await copy.workspace.nx(["release", ...args], {
    ...copy.env,
    ...extra,
  });
  return { status, output: withoutColours(output).replace(/[^\S\n]+$/gm, "") };
}

export function registryCalls(copy: PublishCopy): CargoCall[] {
  return copy.workspace
    .cargoCalls()
    .filter((call) => call.args[0] === "publish" || call.args[0] === "info");
}

export function isProbe(call: CargoCall): boolean {
  return call.args[0] === "publish" && call.args.includes("--no-verify");
}

export function trackedFiles(workspace: FixtureWorkspace, untracked = true): Map<string, string> {
  const files = new Map<string, string>();
  const paths = git(
    workspace,
    "ls-files",
    "-z",
    "--cached",
    ...(untracked ? ["--others", "--exclude-standard"] : []),
  )
    .split("\0")
    .filter((path) => path !== "");
  for (const path of [...new Set(paths)].sort()) {
    files.set(path, readFileSync(join(workspace.root, path), "utf8"));
  }
  return files;
}

export function uploadNames(copy: PublishCopy): string[] {
  return copy.registry
    .allUploads()
    .map(
      (upload) => `${upload.registry ?? SparseRegistry.registryName}:${upload.name}@${upload.vers}`,
    );
}

export function publishCalls(
  copy: PublishCopy,
): { cwd: string; flags: string[]; crates: string[] }[] {
  return registryCalls(copy)
    .filter((call) => call.args[0] === "publish" && !isProbe(call))
    .map((call) => ({
      cwd: call.cwd,
      flags: call.args.filter((arg, index, args) => arg !== "-p" && args[index - 1] !== "-p"),
      crates: call.args.filter((_, index, args) => args[index - 1] === "-p").sort(),
    }));
}

export function withReleaseGroups(groups: Record<string, string[]>): FileChanges {
  return {
    "nx.json": (nxJson) => {
      const config = JSON.parse(nxJson ?? "{}");
      config.release.groups = Object.fromEntries(
        Object.entries(groups).map(([name, projects]) => [
          name,
          { projects, projectsRelationship: "independent" },
        ]),
      );
      return `${JSON.stringify(config, null, 2)}\n`;
    },
  };
}

export function replacing(files: readonly string[], from: string, to: string): FileChanges {
  return Object.fromEntries(
    files.map((file) => [
      file,
      (content: string | undefined) => (content ?? "").split(from).join(to),
    ]),
  );
}

export const registryKeyManifests = ["rust/Cargo.toml", "tools/Cargo.toml"];

export function cargoIn(
  copy: PublishCopy,
  folder: string,
  ...args: string[]
): { status: number | null; output: string } {
  const run = spawnSync("cargo", args, {
    cwd: join(copy.workspace.root, folder),
    env: testEnvironment(copy.env),
    encoding: "utf8",
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

export const plainCrate: FileChanges = {
  "rust/crates/plain/Cargo.toml": [
    "[package]",
    'name = "pub-plain"',
    'version = "0.1.0"',
    'description = "A crate of the publishing tests without a publish list"',
    "edition.workspace = true",
    "license.workspace = true",
    "",
  ].join("\n"),
  "rust/crates/plain/src/lib.rs": "pub fn plain() -> u32 {\n    4\n}\n",
};

export function publishList(manifest: string, list: readonly string[]): FileChanges {
  return {
    [manifest]: (content) => {
      const line = `publish = ${JSON.stringify(list)}`;
      const text = content ?? "";
      return /^publish = .*$/m.test(text)
        ? text.replace(/^publish = .*$/m, line)
        : text.replace(/^(license(\.workspace)? = .*)$/m, `$1\n${line}`);
    },
  };
}

export function allOf(...changes: FileChanges[]): FileChanges {
  const merged: FileChanges = {};
  for (const change of changes) {
    for (const [file, value] of Object.entries(change)) {
      const before = merged[file];
      merged[file] =
        before === undefined
          ? value
          : (content) => {
              const first = typeof before === "function" ? before(content) : before;
              return typeof value === "function" ? value(first ?? undefined) : value;
            };
    }
  }
  return merged;
}

/** Env for reading `publish-crates` offline without starting the harness registry. */
export const offlineRegistryKeyEnv: Readonly<Record<string, string>> = {
  CARGO_REGISTRIES_NX_RUST_TEST_INDEX: "sparse+http://127.0.0.1:9/index/",
  CARGO_NET_OFFLINE: "true",
};
