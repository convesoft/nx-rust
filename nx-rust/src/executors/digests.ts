import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Lockfile,
  LockfileError,
  memberDigest,
  type PackageVersion,
  parseLockfile,
} from "../cargo/lockfile";
import { messageOf } from "../common";
import { commandsFolderName, digestFileName } from "../graph/lockfile-task";

export interface DigestCheck {
  task: string;
  lockfile: string;
  folder: string;
  commandFolder: string | undefined;
  members: PackageVersion[];
  /** Under `hakari`, every workspace member checked after a shared cargo command. */
  sharedMembers?: PackageVersion[];
  workspace: string;
}

export interface DigestWrite {
  lockfile: string;
  folder: string;
  commandFolder: string | undefined;
  members: PackageVersion[];
}

// Keeps the crate's own members first so diagnostics name its own drift before sibling members.
// @mara implements REQ-EXTERNAL-DEPS
export function heldMembers(
  own: readonly PackageVersion[],
  everyDigest: boolean,
  workspaceMembers: readonly PackageVersion[] | undefined,
): PackageVersion[] | undefined {
  if (!everyDigest) return [...own];
  if (workspaceMembers === undefined || workspaceMembers.length === 0) return undefined;
  const names = new Set(own.map((member) => member.name));
  return [...own, ...workspaceMembers.filter((member) => !names.has(member.name))];
}

export const commandCopyLifetime = 24 * 60 * 60 * 1000;

// Atomically writes shared digests and per-command private copies, pruning removed members and stale copies.
export function writeDigests(
  task: string,
  step: DigestWrite,
  now = Date.now(),
): string | undefined {
  let digests: Map<string, string>;
  try {
    const lockfile = readLockfile(step.lockfile);
    digests = new Map(
      step.members.map((member) => [digestFileName(member.name), memberDigest(lockfile, member)]),
    );
  } catch (error) {
    if (error instanceof LockfileError) {
      return `${task}: nx-rust cannot read the digests of the workspace's members from ${step.lockfile}, which cargo update left: ${error.message}.`;
    }
    throw error;
  }
  removeOldCommandFolders(join(step.folder, commandsFolderName), now);
  for (const folder of [step.commandFolder, step.folder]) {
    if (folder === undefined) continue;
    mkdirSync(folder, { recursive: true });
    for (const [file, digest] of digests) {
      const temporary = join(folder, `.${file}.${process.pid}.tmp`);
      writeFileSync(temporary, `${digest}\n`);
      renameSync(temporary, join(folder, file));
    }
  }
  for (const file of readdirSync(step.folder)) {
    if (!digests.has(file) && file !== commandsFolderName) {
      rmSync(join(step.folder, file), { recursive: true, force: true });
    }
  }
  return undefined;
}

// Verifies three-way equality: this command's private copy, the shared hashed file, and current Cargo.lock.
// @mara implements REQ-DIAGNOSTICS
export function checkDigests(check: DigestCheck): string | undefined {
  const where = check.workspace === "." ? "at the repository root" : `in ${check.workspace}`;
  const failure = (reason: string) =>
    [
      `${check.task}: ${reason}`,
      `Cargo.lock of the Cargo workspace ${where}, or its digest, changed while the run went on, such as through an edit of a Cargo.toml or through another nx command that ran at the same time, so that cargo may have built with locked dependencies that the task's cache key does not describe. The task fails, so that Nx stores no result for it; run it again.`,
    ].join("\n");
  if (check.commandFolder === undefined) {
    return failure(
      "this nx command has no id from the plugin's preTasksExecution hook, so nx-rust cannot tell which digests its lockfile task wrote.",
    );
  }
  let lockfile: Lockfile;
  try {
    lockfile = readLockfile(check.lockfile);
  } catch (error) {
    if (error instanceof LockfileError) {
      return failure(`nx-rust cannot read ${check.lockfile} after cargo's call: ${error.message}.`);
    }
    throw error;
  }
  for (const member of check.members) {
    let current: string;
    try {
      current = memberDigest(lockfile, member);
    } catch (error) {
      if (error instanceof LockfileError) {
        return failure(
          `after cargo's call, ${check.lockfile} no longer gives the locked dependencies of ${member.name}: ${error.message}.`,
        );
      }
      throw error;
    }
    const file = digestFileName(member.name);
    const own = readDigest(join(check.commandFolder, file));
    if (own === undefined) {
      return failure(
        `the digest of the locked dependencies of ${member.name} that this command's lockfile task wrote is missing from ${check.commandFolder}.`,
      );
    }
    const shared = readDigest(join(check.folder, file));
    if (shared !== own || current !== own) {
      return failure(
        `the locked dependencies of ${member.name} had the digest ${own} when this command's lockfile task ran; now Cargo.lock gives ${current}, and the digest file that Nx hashed holds ${shared ?? "nothing"}.`,
      );
    }
  }
  return undefined;
}

function readDigest(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
}

function removeOldCommandFolders(commands: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(commands);
  } catch {
    return;
  }
  for (const name of names) {
    const folder = join(commands, name);
    try {
      if (now - statSync(folder).mtimeMs > commandCopyLifetime) {
        rmSync(folder, { recursive: true, force: true });
      }
    } catch {
      // Removed by another command meanwhile.
    }
  }
}

function readLockfile(path: string): Lockfile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new LockfileError(`it cannot be read (${messageOf(error)})`);
  }
  return parseLockfile(text);
}
