import { createHash } from "node:crypto";
import { compareText } from "../common";
import type { Input } from "./inputs";
import { realPath } from "./real-path";

// No target names this input; Nx still hashes a project's named inputs into its tasks' and dependents' keys.
export const warningsInputName = "nx-rust-warnings";

// Digest lives in an unreferenced named input's runtime string (never executed) so keys track warnings
// and cache hits replay the current graph's warnings; absent when empty so clean projects keep unchanged keys.
// @mara implements REQ-DIAGNOSTICS
export function warningsInput(
  warnings: readonly string[],
  repositoryRoot: string,
  causes: readonly string[] = [],
): Record<string, Input[]> {
  return warnings.length === 0 && causes.length === 0
    ? {}
    : {
        [warningsInputName]: [
          { runtime: `echo ${warningsDigest(warnings, repositoryRoot, causes)}` },
        ],
      };
}

/** SHA-256 over deduplicated sorted warnings (with repo paths made relative) and `createDependencies` causes. */
export function warningsDigest(
  warnings: readonly string[],
  repositoryRoot: string,
  causes: readonly string[] = [],
): string {
  const roots = [...new Set([repositoryRoot, realPath(repositoryRoot)])].sort(
    (a, b) => b.length - a.length,
  );
  const relative = (warning: string) =>
    roots.reduce((text, root) => withRelativePaths(text, root), warning);
  const normalised = [...new Set(warnings.map(relative))].sort(compareText);
  const hashed =
    causes.length === 0
      ? normalised
      : { warnings: normalised, targetDefaults: [...new Set(causes)].sort(compareText) };
  return createHash("sha256").update(JSON.stringify(hashed)).digest("hex");
}

// Rewrite paths under `root` to relative and `root` itself to `.` without matching siblings like `/repo-old`.
function withRelativePaths(text: string, root: string): string {
  if (root === "/" || root === "") return text;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`(?<![\\w.-])${escaped}/`, "g"), "")
    .replace(new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, "g"), ".");
}
