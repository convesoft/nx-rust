import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { gitText, type WideningContext } from "./affected";

/**
 * `changed` without the workspace's root manifest where only its comments or layout changed since
 * each collection. Every test has that manifest among its inputs because Cargo reads it, and Cargo
 * sees no difference. The manifest of a package stays, since the package's own tests may read its
 * text, and so does one that `fileInputs` declares.
 *
 * @param upTo what `changed` compares the collections with
 */
// @mara implements REQ-SELECTION-SAFETY
// @mara implements ADR-MANIFEST-COMMENTS
export function withoutManifestComments(
  changed: readonly string[],
  context: WideningContext,
  collections: { cwd: string; commits: readonly string[]; upTo: "working tree" | "HEAD" },
  env: NodeJS.ProcessEnv,
): readonly string[] {
  const { cwd, commits, upTo } = collections;
  const folder = context.workspaceFolder;
  const manifest = folder === "" ? "Cargo.toml" : `${folder}/Cargo.toml`;
  if (
    !changed.includes(manifest) ||
    context.members.some((member) => member.folder === folder) ||
    context.declared(manifest)
  ) {
    return changed;
  }
  const committed = (commit: string) => {
    const text = gitText(cwd, `${commit}:./Cargo.toml`, env);
    return typeof text === "string" ? values(text) : undefined;
  };
  const current = upTo === "HEAD" ? committed("HEAD") : values(readText(join(cwd, "Cargo.toml")));
  return current !== undefined &&
    commits.every((commit) => isDeepStrictEqual(committed(commit), current))
    ? changed.filter((path) => path !== manifest)
    : changed;
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The parsed manifest, or `undefined` for one that cannot be compared. */
function values(text: string | undefined): object | undefined {
  try {
    const manifest = text === undefined ? undefined : parse(text, { integersAsBigInt: true });
    return holdsDate(manifest) ? undefined : manifest;
  } catch {
    return undefined;
  }
}

/** The parser rounds times to milliseconds, so two different ones can look equal. */
function holdsDate(value: unknown): boolean {
  if (value instanceof Date) return true;
  return typeof value === "object" && value !== null && Object.values(value).some(holdsDate);
}
