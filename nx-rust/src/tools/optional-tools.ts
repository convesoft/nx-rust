import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { hostTriple, probeRustc } from "../cargo/host-triple";
import type { CargoPackage } from "../cargo/metadata";
import { cargoHome } from "../cargo/redirections";
import { compareText, formatList } from "../common";
import { producesArtifact, reportedArtifacts } from "../graph/artifact-kinds";
import type { ArtifactKind } from "../graph/settings";
import { wasmTriple } from "../graph/wasm";
import { installedNapiCli } from "./napi-cli";

export interface ToolWorkspace {
  root: string;
  members?: readonly CargoPackage[];
  testRunner?: "nextest";
  affectedTests?: true;
  featureUnification?: "hakari" | "cargo" | "workspace-build";
}

export interface ToolContext {
  workspaceRoot: string;
  workspaces: ToolWorkspace[];
  env: NodeJS.ProcessEnv;
  folder?: string;
}

export type OptionalToolId =
  | "cargo-nextest"
  | "cargo-affected"
  | "llvm-tools"
  | "cargo-hakari"
  | "wasm-bindgen"
  | "wasm-target"
  | "napi"
  | "cargo-deny"
  | "cargo-audit";

export interface OptionalTool {
  id: OptionalToolId;
  name: string;
  install: string;
  installed(context: ToolContext): boolean;
  neededBy(context: ToolContext): string[];
}

export const cargoDenyConfigurationFiles = ["deny.toml", ".deny.toml", ".cargo/deny.toml"];

export { wasmTriple };

function cargoSubcommandTool(
  subcommand: "nextest" | "affected" | "hakari" | "deny" | "audit",
  install: string,
  neededBy: (context: ToolContext) => string[],
): OptionalTool {
  const id: OptionalToolId = `cargo-${subcommand}`;
  return {
    id,
    name: id,
    install,
    installed: (context) => cargoSubcommandInstalled(subcommand, context.env, toolFolder(context)),
    neededBy,
  };
}

function workspaceNeeds(
  predicate: (workspace: ToolWorkspace) => boolean,
  phrase: (folder: string) => string,
): (context: ToolContext) => string[] {
  return (context) =>
    context.workspaces.filter(predicate).map((workspace) => phrase(describeFolder(workspace.root)));
}

/** Optional tools in `init` report order. */
// @mara implements REQ-INIT
export const optionalTools: readonly OptionalTool[] = [
  cargoSubcommandTool(
    "nextest",
    "Install it as https://nexte.st/docs/installation/ describes.",
    workspaceNeeds(
      (workspace) => workspace.testRunner === "nextest",
      (folder) =>
        `the nextest runner that the Cargo workspace in ${folder} chooses for its test targets (testRunner)`,
    ),
  ),
  cargoSubcommandTool(
    "affected",
    "Install it as https://github.com/max-sixty/cargo-affected describes.",
    workspaceNeeds(
      (workspace) => workspace.affectedTests === true,
      (folder) =>
        `the selection of affected tests that the Cargo workspace in ${folder} turns on for its test targets (affectedTests)`,
    ),
  ),
  {
    id: "llvm-tools",
    name: "the llvm-tools component (llvm-cov and llvm-profdata)",
    install:
      "Install it with `rustup component add llvm-tools` for the toolchain of the workspace, or put the llvm-cov and llvm-profdata of that toolchain's LLVM version on PATH.",
    installed: llvmToolsInstalled,
    neededBy: workspaceNeeds(
      (workspace) => workspace.affectedTests === true,
      (folder) =>
        `the coverage collection that the Cargo workspace in ${folder} gets with the selection of affected tests (affectedTests)`,
    ),
  },
  cargoSubcommandTool(
    "hakari",
    "Install it with `cargo install --locked cargo-hakari` (https://docs.rs/cargo-hakari).",
    workspaceNeeds(
      (workspace) => workspace.featureUnification === "hakari",
      (folder) => `the hakari-check target of the Cargo workspace in ${folder}`,
    ),
  ),
  {
    id: "wasm-bindgen",
    name: "the wasm-bindgen CLI",
    install:
      "Install the version of the wasm-bindgen crate in your Cargo.lock with `cargo install --locked wasm-bindgen-cli --version <version>`.",
    installed: (context) =>
      findExecutable("wasm-bindgen", searchPath(context.env, toolFolder(context))) !== undefined,
    neededBy: wasmBuildTargets,
  },
  {
    id: "wasm-target",
    name: `the ${wasmTriple} target`,
    install: `Install it with \`rustup target add ${wasmTriple}\`.`,
    installed: wasmTargetInstalled,
    neededBy: wasmBuildTargets,
  },
  {
    id: "napi",
    name: "the napi CLI",
    install:
      "Add @napi-rs/cli 3.4.0 or a later 3.x release to the devDependencies of the crate's package.json or of the repository's (https://napi.rs).",
    // Each napi-build crate resolves @napi-rs/cli from its own folder.
    installed: (context) => {
      const folders = artifactCrates(context, "napi").map(({ folder }) =>
        join(context.workspaceRoot, folder),
      );
      return folders.length > 0
        ? folders.every((folder) => installedNapiCli(folder) !== undefined)
        : installedNapiCli(context.workspaceRoot) !== undefined ||
            findExecutable("napi", [
              join(context.workspaceRoot, "node_modules", ".bin"),
              ...searchPath(context.env, toolFolder(context)),
            ]) !== undefined;
    },
    neededBy: (context) =>
      artifactCrates(context, "napi").map(
        ({ name, folder }) =>
          `the napi-build target of the crate ${name} in ${describeFolder(folder)}`,
      ),
  },
  cargoSubcommandTool(
    "deny",
    "Install it with `cargo install --locked cargo-deny` (https://crates.io/crates/cargo-deny).",
    (context) =>
      context.workspaces.flatMap((workspace) => {
        const file = cargoDenyConfigurationFiles.find((name) =>
          existsSync(join(context.workspaceRoot, workspace.root, name)),
        );
        return file === undefined
          ? []
          : [
              `the deny target that ${join(workspace.root, file)} gives the Cargo workspace in ${describeFolder(workspace.root)}`,
            ];
      }),
  ),
  // No setting asks for `audit` (inferred on every workspace), so init reports it as not needed.
  cargoSubcommandTool(
    "audit",
    "Install it with `cargo install --locked cargo-audit` (https://crates.io/crates/cargo-audit).",
    () => [],
  ),
];

export function missingToolMessage(tool: OptionalTool, neededBy: readonly string[]): string {
  const needs = neededBy.length === 1 ? "needs" : "need";
  return `${sentenceStart(tool.name)} is not installed, but ${formatList(neededBy)} ${needs} it. ${tool.install}`;
}

export class MissingToolError extends Error {
  constructor(
    readonly tool: OptionalTool,
    readonly neededBy: string,
  ) {
    super(missingToolMessage(tool, [neededBy]));
    this.name = "MissingToolError";
  }
}

// @mara implements REQ-DIAGNOSTICS
export function requireTool(
  id: OptionalToolId,
  neededBy: string,
  context: ToolContext,
  tools: readonly OptionalTool[] = optionalTools,
): void {
  const tool = tools.find((candidate) => candidate.id === id);
  if (tool === undefined) {
    throw new Error(`nx-rust has no tool "${id}" in its table of tools.`);
  }
  if (!tool.installed(context)) {
    throw new MissingToolError(tool, neededBy);
  }
}

function artifactCrates(
  context: ToolContext,
  kind: ArtifactKind,
): { name: string; folder: string }[] {
  return context.workspaces.flatMap((workspace) =>
    (workspace.members ?? [])
      .filter((pkg) => {
        const artifacts = reportedArtifacts(pkg);
        return producesArtifact(
          { pkg, settings: artifacts === undefined ? {} : { artifacts } },
          kind,
        );
      })
      .map((pkg) => ({
        name: pkg.name,
        folder: relative(context.workspaceRoot, dirname(pkg.manifest_path)) || ".",
      }))
      .sort((a, b) => compareText(a.folder, b.folder)),
  );
}

function wasmBuildTargets(context: ToolContext): string[] {
  return artifactCrates(context, "wasm").map(
    ({ name, folder }) => `the wasm-build target of the crate ${name} in ${describeFolder(folder)}`,
  );
}

export function describeFolder(folder: string): string {
  return folder === "." || folder === "" ? "the repository root" : folder;
}

export function cargoSubcommandInstalled(
  name: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): boolean {
  return (
    findExecutable(`cargo-${name}`, [join(cargoHome(cwd, env), "bin"), ...searchPath(env, cwd)]) !==
    undefined
  );
}

export function findExecutable(name: string, folders: readonly string[]): string | undefined {
  for (const folder of folders) {
    if (folder === "") {
      continue;
    }
    const candidate = join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

export function searchPath(env: NodeJS.ProcessEnv, cwd: string): string[] {
  return env.PATH === undefined
    ? []
    : env.PATH.split(delimiter).map((entry) => resolve(cwd, entry));
}

function toolFolder(context: ToolContext): string {
  return context.folder ?? context.workspaceRoot;
}

function wasmTargetInstalled(context: ToolContext): boolean {
  const sysroot = probeRustc(["--print", "sysroot"], toolFolder(context), context.env);
  return sysroot !== undefined && existsSync(join(sysroot.trim(), "lib", "rustlib", wasmTriple));
}

// cargo-affected checks sysroot, then xcrun on macOS, then PATH.
function llvmToolsInstalled(context: ToolContext): boolean {
  const folder = toolFolder(context);
  const sysroot = probeRustc(["--print", "sysroot"], folder, context.env);
  const host = sysroot === undefined ? undefined : hostTriple(folder, context.env);
  const sysrootBin =
    sysroot !== undefined && host !== undefined
      ? join(sysroot.trim(), "lib", "rustlib", host, "bin")
      : undefined;
  const env = { ...context.env, RUSTUP_AUTO_INSTALL: "0" };
  const path = searchPath(context.env, folder);
  return ["llvm-cov", "llvm-profdata"].every(
    (tool) =>
      (sysrootBin !== undefined && findExecutable(tool, [sysrootBin]) !== undefined) ||
      (process.platform === "darwin" &&
        spawnSync("xcrun", ["--find", tool], { env, stdio: "ignore" }).status === 0) ||
      findExecutable(tool, path) !== undefined,
  );
}

function sentenceStart(name: string): string {
  return name.startsWith("the ") ? `The ${name.slice(4)}` : name;
}
