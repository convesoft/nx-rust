import type { Tree } from "@nx/devkit";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parse } from "smol-toml";
import { errorCode, formatList } from "../common";
import { shellWord } from "../executors/cargo-invocation";
import { ReleaseError } from "./manifests";
import { errorMessage, isAbsence, treePath } from "./places";
import {
  type ReleaseCrate,
  type ReleaseRepository,
  type ReleaseWorkspace,
  repositoryPath,
} from "./repository";

interface LockedPackage {
  name?: unknown;
  version?: unknown;
  source?: unknown;
}

export type LockfileState =
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; text: string; packages: LockedPackage[] };

export interface LockfileRun {
  lockfiles: Map<string, ReleaseWorkspace>;
  written: Set<string>;
  lockfileStates: Map<string, LockfileState>;
}

interface LockfileFailure {
  workspace: ReleaseWorkspace;
  reason: string;
  output: string;
  cargoFailed: boolean;
}

export function updateVersionedLockfiles(
  run: LockfileRun | undefined,
  cwd: string,
  options: { dryRun?: boolean },
): { changedFiles: string[]; deletedFiles: string[] } {
  if (options.dryRun || run === undefined || run.lockfiles.size === 0) {
    return { changedFiles: [], deletedFiles: [] };
  }
  const changed: string[] = [];
  const failures: LockfileFailure[] = [];
  const fail = (workspace: ReleaseWorkspace, reason: string, output = "", cargoFailed = false) =>
    failures.push({ workspace, reason, output, cargoFailed });

  for (const [lockfile, workspace] of [...run.lockfiles].sort(([a], [b]) => a.localeCompare(b))) {
    const file = join(cwd, lockfile);
    const before = readLockfile(file);
    if (before.kind === "absent") {
      continue;
    }
    if (before.kind === "unreadable") {
      fail(workspace, `nx release version cannot read ${lockfile}: ${before.reason}`);
      continue;
    }
    const update = spawnSync("cargo", ["update", "--workspace"], {
      cwd: dirname(file),
      env: process.env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (update.error !== undefined || update.status !== 0) {
      fail(
        workspace,
        errorCode(update.error) === "ENOENT"
          ? "cargo was not found on PATH"
          : update.error !== undefined
            ? update.error.message
            : update.signal
              ? `cargo was stopped by ${update.signal}`
              : `cargo exited with status ${update.status}`,
        (update.stderr ?? "").trim(),
        true,
      );
      continue;
    }
    const after = readLockfile(file);
    if (after.kind !== "read") {
      fail(
        workspace,
        `nx release version cannot read ${lockfile} after cargo update --workspace: ${after.kind === "absent" ? "it does not exist" : after.reason}`,
      );
      continue;
    }
    if (after.text !== before.text) {
      const path = treePath(cwd, lockfile);
      changed.push(path);
      console.log(
        path === lockfile
          ? `Updated ${lockfile} with cargo update --workspace`
          : `Updated ${path}, to which ${lockfile} leads, with cargo update --workspace`,
      );
    }
  }
  const staged = changed.filter((path) => !gitIgnores(cwd, path));
  if (failures.length > 0) {
    throw new ReleaseError(recoveryMessage(cwd, run, failures, changed, staged));
  }
  return { changedFiles: staged, deletedFiles: [] };
}

function recoveryMessage(
  cwd: string,
  run: LockfileRun,
  failures: readonly LockfileFailure[],
  changed: readonly string[],
  staged: readonly string[],
): string {
  const one = failures.length === 1;
  const workspaces = `${one ? "the Cargo workspace" : "the Cargo workspaces"} ${formatList(failures.map(({ workspace }) => workspace.rootManifest))}`;
  const written = [...new Set([...run.written, ...staged])].sort();
  const untracked = untrackedFiles(cwd, written);
  const restorable = written.filter((file) => !untracked.includes(file));
  const folders = failures.map(({ workspace }) => posix.dirname(workspace.rootManifest));
  const byHand =
    untracked.length === 0
      ? ""
      : `take back ${formatList(untracked)}, which git does not track, by hand`;
  return [
    failures.every(({ cargoFailed }) => cargoFailed)
      ? `cargo update --workspace failed in ${workspaces}, so nx release version cannot bring ${one ? "its" : "their"} Cargo.lock up to date:`
      : `nx release version cannot bring the Cargo.lock of ${workspaces} up to date:`,
    ...failures.flatMap(({ workspace, reason, output }) => [
      `- ${workspace.rootManifest}: ${reason}`,
      ...(output === "" ? [] : output.split("\n").map((line) => `    ${line}`)),
    ]),
    `Nx has written the new versions${changed.length > 0 ? ` and cargo has updated ${formatList(changed)}` : ""}, and made no commit or tag.`,
    ...(restorable.length === 0
      ? [`To go back, ${byHand}, and run nx release version again once cargo works.`]
      : [
          `To go back, run this in the root of the Nx workspace,${byHand === "" ? "" : ` ${byHand},`} and run nx release version again once cargo works:`,
          // git reads a path in `*`, `?`, `[` or `\` as a pattern otherwise.
          `    git ${restorable.some((file) => /[*?[\\]/.test(file)) ? "--literal-pathspecs " : ""}checkout -- ${restorable.map(shellWord).join(" ")}`,
        ]),
    `To go on instead, correct what cargo reports, run ${folders.length === 1 ? "this" : "these"} in the root of the Nx workspace, and commit and tag the release yourself:`,
    // cd would read a folder that starts with `-` as an option.
    ...folders.map(
      (folder) =>
        `    (cd ${shellWord(folder.startsWith("-") ? `./${folder}` : folder)} && cargo update --workspace)`,
    ),
  ].join("\n");
}

export function staleLockfiles(
  tree: Tree,
  repository: ReleaseRepository,
  run: LockfileRun,
  crate: ReleaseCrate,
  files: readonly string[],
): { lockfiles: Map<string, ReleaseWorkspace>; unreadable: string[] } {
  const lockfiles = new Map<string, ReleaseWorkspace>();
  const unreadable: string[] = [];
  for (const workspace of repository.workspaces) {
    const lockfile = posix.join(posix.dirname(workspace.rootManifest), "Cargo.lock");
    const file = join(tree.root, lockfile);
    let state = run.lockfileStates.get(file);
    if (state === undefined) {
      state = readLockfile(file, true);
      run.lockfileStates.set(file, state);
    }
    if (state.kind === "unreadable") {
      unreadable.push(`- ${lockfile}: ${state.reason}`);
    } else if (
      state.kind === "read" &&
      (changesWorkspace(repository, workspace, files) ||
        // A lockfile names no path; another path crate of the same name/version only costs a no-op update.
        state.packages.some(
          (pkg) =>
            pkg.name === crate.name && pkg.version === crate.version && pkg.source === undefined,
        ))
    ) {
      lockfiles.set(lockfile, workspace);
    }
  }
  return { lockfiles, unreadable };
}

function changesWorkspace(
  repository: ReleaseRepository,
  workspace: ReleaseWorkspace,
  files: readonly string[],
): boolean {
  return files.some(
    (file) =>
      file === workspace.rootManifest ||
      workspace.crates.some((member) => member.manifest === file) ||
      workspace.configFiles.some(
        (configFile) => repositoryPath(repository.root, configFile) === file,
      ),
  );
}

function readLockfile(file: string, parsePackages = false): LockfileState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return isAbsence(error)
      ? { kind: "absent" }
      : { kind: "unreadable", reason: errorMessage(error) };
  }
  if (!parsePackages) {
    return { kind: "read", text, packages: [] };
  }
  try {
    const lock = parse(text) as { package?: unknown };
    return {
      kind: "read",
      text,
      packages: Array.isArray(lock.package) ? (lock.package as LockedPackage[]) : [],
    };
  } catch (error) {
    return { kind: "unreadable", reason: `no valid TOML: ${errorMessage(error).split("\n")[0]}` };
  }
}

function gitIgnores(cwd: string, path: string): boolean {
  return (
    spawnSync("git", ["check-ignore", "--quiet", "--", path], { cwd, stdio: "ignore" }).status === 0
  );
}

function untrackedFiles(cwd: string, files: readonly string[]): string[] {
  if (files.length === 0) {
    return [];
  }
  const listed = spawnSync("git", ["--literal-pathspecs", "ls-files", "-z", "--", ...files], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (listed.status !== 0) {
    return [];
  }
  const tracked = new Set(listed.stdout.split("\0"));
  return files.filter((file) => !tracked.has(file));
}
