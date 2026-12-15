import type { TargetDependencyConfig } from "@nx/devkit";
import { posix } from "node:path";

// Nx hashes dependency outputs only inside the repo and omits `.nx/workspace-data` from its file map.
export const digestRoot = ".nx/workspace-data/nx-rust/lockfile";

/** Marks a run that excludes task dependencies. */
export const runIdVariable = "NX_RUST_RUN_ID";

/** Per-command id for private lockfile digest copies; never hashed as an input. */
export const commandIdVariable = "NX_RUST_COMMAND_ID";

export const commandsFolderName = "commands";

/** Single-segment folder under {@link digestRoot} so nested workspaces never overlap or contain glob chars. */
export function digestFolder(workspaceRoot: string): string {
  return posix.join(digestRoot, workspaceSegment(workspaceRoot));
}

export function workspaceSegment(workspaceRoot: string): string {
  return workspaceRoot === "."
    ? "%2E"
    : [...Buffer.from(workspaceRoot, "utf8")]
        .map((byte) =>
          /[A-Za-z0-9._-]/.test(String.fromCharCode(byte))
            ? String.fromCharCode(byte)
            : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
        )
        .join("");
}

export function digestFile(workspaceRoot: string, packageName: string): string {
  return posix.join(digestFolder(workspaceRoot), digestFileName(packageName));
}

export function digestFileName(packageName: string): string {
  return `${packageName}.digest`;
}

// Nested under a subfolder so `*.digest` globs never match per-command copies.
export function commandDigestFolder(workspaceRoot: string, commandId: string): string {
  return posix.join(digestFolder(workspaceRoot), commandsFolderName, commandId);
}

/** `dependsOn` entry targeting a workspace's lockfile task by escaped root directory (immune to JS/project renames). */
export function lockfileDependency(workspaceRoot: string, target: string): TargetDependencyConfig {
  return { projects: [directoryPattern(workspaceRoot)], target };
}

export function directoryPattern(root: string): string {
  return `directory:${root.replace(/[\\*?[\](){}!+@]/g, "\\$&")}`;
}
