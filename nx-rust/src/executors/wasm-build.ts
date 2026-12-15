import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { type Lockfile, LockfileError, parseLockfile, reachedEntries } from "../cargo/lockfile";
import { formatList, messageOf } from "../common";
import type { TargetCargoMetadata } from "../graph/targets";
import { type WasmTarget, wasmPackageFolder, wasmTargets, wasmTriple } from "../graph/wasm";
import {
  describeFolder,
  findExecutable,
  MissingToolError,
  requireTool,
  searchPath,
} from "../tools/optional-tools";
import { cargoEnvironment } from "./cargo-invocation";
import { type CargoArtifact, reportedCdylibFiles } from "./cargo-output";
import { type GroupMember, type LiveOutput, type MemberResult, runGroup } from "./group-run";

export interface WasmTask {
  crateFolder: string;
  cli: string;
  version: string;
  wasmTarget: WasmTarget;
}

export class WasmTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WasmTaskError";
  }
}

export function sharedLibraryMessage(
  task: string,
  crate: string,
  sharedLibrary: string,
  artifact: string,
): string {
  return `${task}: the library of ${crate} has the file name of another crate's library: ${sharedLibrary}. Cargo builds one file for crates whose libraries share a file name, so that ${artifact} could hold the other crate's functions. The task does not run, so that Nx stores no result for it. Give the crates different [lib] names in their Cargo.toml.`;
}

export function artifactFail(task: string, message: string): MemberResult {
  return {
    success: false,
    output: `${task}: ${message} The task does not run, so that Nx stores no result for it.`,
  };
}

export function singleCdylibFile(
  member: GroupMember,
  reported: readonly string[],
  opts: {
    singular: string;
    plural: string;
    extra?: string;
    noneReason: string;
    manyReason: string;
  },
): string | MemberResult {
  if (reported.length === 1) return reported[0];
  const crate = member.prepared.crate ?? "the crate";
  const files = reported.map((file) => relative(member.invocation.cwd, file)).join(" and ");
  return artifactFail(
    member.prepared.task,
    reported.length === 0
      ? `cargo reported no ${opts.singular} of ${crate} in this compile${opts.extra ?? ""}, so ${opts.noneReason}. Give the crate's [lib] table crate-type = ["cdylib"].`
      : `cargo reported ${reported.length} ${opts.plural} of ${crate} in this compile, ${files}, so ${opts.manyReason}.`,
  );
}

/** Run a cdylib artifact group, collect reported cdylib files, and post-process each passing member. */
export async function runCdylibGroup(
  members: readonly GroupMember[],
  verbose: boolean,
  live: LiveOutput,
  filePattern: RegExp,
  onBuilt: (
    member: GroupMember,
    reported: readonly string[],
    index: number,
  ) => MemberResult | Promise<MemberResult>,
): Promise<MemberResult[]> {
  let artifacts: readonly CargoArtifact[] = [];
  const compiled = await runGroup(members, verbose, live, (reported) => {
    artifacts = reported;
  });
  const libraries = reportedCdylibFiles(artifacts, filePattern);
  const results: MemberResult[] = [];
  for (const [index, member] of members.entries()) {
    const result = compiled[index];
    if (!result.success) {
      results.push(result);
      continue;
    }
    const next = await onBuilt(
      member,
      libraries.get(member.invocation.package?.id ?? "") ?? [],
      index,
    );
    results.push({
      success: next.success,
      output: result.output === "" ? next.output : `${result.output}\n${next.output}`,
    });
  }
  return results;
}

/** Pre-cargo checks for `wasm-build`: shared library, target option, toolchain/CLI, and Cargo.lock version match. */
// @mara implements REQ-ARTIFACT-TARGETS
// @mara implements REQ-DIAGNOSTICS
export function prepareWasmTask(
  task: string,
  crate: string,
  metadata: TargetCargoMetadata,
  crateFolder: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { wasmTarget?: unknown },
  repositoryRoot: string,
  version?: string,
): WasmTask {
  const fail: (msg: string) => never = (msg) => {
    throw new WasmTaskError(`${task}: ${msg}`);
  };
  if (metadata.sharedLibrary !== undefined) {
    throw new WasmTaskError(
      sharedLibraryMessage(task, crate, metadata.sharedLibrary, "the wasm package"),
    );
  }
  const { wasmTarget } = options;
  if (typeof wasmTarget !== "string" || !(wasmTargets as readonly string[]).includes(wasmTarget)) {
    fail(
      `the option wasmTarget is ${JSON.stringify(wasmTarget)}, but wasm-build writes the wasm targets ${formatList(wasmTargets.map((name) => `"${name}"`))} of the wasm-bindgen CLI. Set wasmTarget to one of them.`,
    );
  }
  const workspace = describeFolder(relative(repositoryRoot, cwd) || ".");
  const neededBy = `the wasm-build target of the crate ${crate} in the Cargo workspace in ${workspace}`;
  const context = { workspaceRoot: repositoryRoot, workspaces: [], env, folder: cwd };
  try {
    requireTool("wasm-target", neededBy, context);
    requireTool("wasm-bindgen", neededBy, context);
  } catch (error) {
    if (error instanceof MissingToolError) fail(error.message);
    throw error;
  }
  // wasm-bindgen-cli requires an exact version match with the crate locked in Cargo.lock.
  const cli = findExecutable("wasm-bindgen", searchPath(env, cwd)) as string;
  const run = spawnSync(cli, ["--version"], { cwd, env, encoding: "utf8" });
  const cliVersion = /^wasm-bindgen (\S+)/m.exec(run.stdout ?? "")?.[1];
  if (run.status !== 0 || cliVersion === undefined) {
    fail(
      `the wasm-bindgen CLI at ${cli} did not print its version with --version, so wasm-build cannot tell whether it matches the wasm-bindgen crate in Cargo.lock. The task does not run, so that Nx stores no result for it.${run.stderr ? `\n${run.stderr.trim()}` : ""}`,
    );
  }
  const locked = lockedVersions(join(cwd, "Cargo.lock"), crate, version);
  if (typeof locked === "string") {
    fail(`${locked} The task does not run, so that Nx stores no result for it.`);
  }
  if (locked.length === 0) {
    fail(
      `${crate} reaches no wasm-bindgen crate in Cargo.lock, so the wasm-bindgen CLI cannot post-process its library. The task does not run, so that Nx stores no result for it. Add wasm-bindgen to the crate's dependencies, or remove "wasm" from the artifacts of its [package.metadata.nx].`,
    );
  }
  if (locked.length > 1) {
    fail(
      `${crate} reaches the wasm-bindgen crate in the versions ${formatList(locked)} in Cargo.lock, and one wasm-bindgen CLI can post-process only one of them. The task does not run, so that Nx stores no result for it. Make the crates of the workspace use one version of wasm-bindgen.`,
    );
  }
  if (locked[0] !== cliVersion) {
    fail(
      `the wasm-bindgen CLI is ${cliVersion}, but Cargo.lock locks the wasm-bindgen crate of ${crate} at ${locked[0]}, and the CLI post-processes only the version it was released with. The task does not run, so that Nx stores no result for it. Install the matching CLI with \`cargo install --locked wasm-bindgen-cli --version ${locked[0]}\`.`,
    );
  }
  return { crateFolder, cli, version: cliVersion, wasmTarget: wasmTarget as WasmTarget };
}

function lockedVersions(
  path: string,
  crate: string,
  version: string | undefined,
): string[] | string {
  let lockfile: Lockfile;
  try {
    lockfile = parseLockfile(readFileSync(path, "utf8"));
  } catch (error) {
    return `wasm-build cannot read the version of the wasm-bindgen crate from ${path}: ${messageOf(error)}.`;
  }
  const own = lockfile.entries.filter(
    (entry) =>
      entry.name === crate &&
      entry.source === undefined &&
      (version === undefined || entry.version === version),
  );
  if (own.length !== 1) {
    return `wasm-build cannot tell the entry of ${crate} in ${path}, which has ${own.length} entries of that name, so it cannot read the version of the wasm-bindgen crate.`;
  }
  try {
    return [
      ...new Set(
        reachedEntries(lockfile, own[0])
          .filter((entry) => entry.name === "wasm-bindgen")
          .map((entry) => entry.version),
      ),
    ].sort();
  } catch (error) {
    if (error instanceof LockfileError) {
      return `wasm-build cannot read the version of the wasm-bindgen crate from ${path}: ${error.message}.`;
    }
    throw error;
  }
}

export function runWasmGroup(
  members: readonly GroupMember[],
  verbose = false,
  live: LiveOutput = "none",
): Promise<MemberResult[]> {
  return runCdylibGroup(members, verbose, live, /\.wasm$/, postProcess);
}

function postProcess(member: GroupMember, reported: readonly string[]): MemberResult {
  const { prepared, invocation } = member;
  const wasm = prepared.wasm as WasmTask;
  const task = prepared.task;
  const file = singleCdylibFile(member, reported, {
    singular: ".wasm file of the cdylib",
    plural: ".wasm files of the cdylib",
    extra: ` for ${wasmTriple}`,
    noneReason: "wasm-build has no file to give the wasm-bindgen CLI",
    manyReason: "wasm-build cannot tell which one is the package's",
  });
  if (typeof file !== "string") return file;
  const folder = join(wasm.crateFolder, wasmPackageFolder);
  rmSync(folder, { recursive: true, force: true });
  const run = spawnSync(wasm.cli, ["--target", wasm.wasmTarget, "--out-dir", folder, file], {
    cwd: invocation.cwd,
    env: cargoEnvironment(invocation, prepared.env),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const said = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  const tail = said === "" ? "" : `\n${said}`;
  if (run.status !== 0) {
    rmSync(folder, { recursive: true, force: true });
    return artifactFail(
      task,
      `the wasm-bindgen CLI ${wasm.version} failed on ${relative(invocation.cwd, file)}${run.error === undefined ? ` with status ${run.status}` : `: ${run.error.message}`}.${tail}`,
    );
  }
  let files: string[] = [];
  try {
    files = readdirSync(folder).sort();
  } catch {}
  // The CLI names the module after the file it reads.
  const module = `${basename(file, ".wasm")}_bg.wasm`;
  if (!files.includes(module)) {
    rmSync(folder, { recursive: true, force: true });
    return artifactFail(
      task,
      `the wasm-bindgen CLI ${wasm.version} ended without error but wrote no ${module} into ${wasmPackageFolder}/.${tail}`,
    );
  }
  return {
    success: true,
    output: [said, `${task}: wrote ${wasmPackageFolder}/ with ${formatList(files)}.`]
      .filter(Boolean)
      .join("\n"),
  };
}
