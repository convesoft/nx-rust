import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gitText, type WideningContext } from "./affected";

/**
 * `changed` without the workspace's root manifest where only comment lines and blank lines changed
 * since each collection. Every test has that manifest among its inputs because Cargo reads it, and
 * Cargo sees no difference. The manifest of a package stays, since the package's own tests may read
 * its text, and so does one that `fileInputs` declares.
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
    return typeof text === "string" ? withoutCommentLines(text) : undefined;
  };
  const current =
    upTo === "HEAD" ? committed("HEAD") : withoutCommentLines(readText(join(cwd, "Cargo.toml")));
  return current !== undefined && commits.every((commit) => committed(commit) === current)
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

/**
 * The manifest without comment lines and blank lines, or `undefined` for one that cannot be
 * compared. Compares text, because a parser can read a value in another way than Cargo. Only in a
 * multi-line string can such a line be data.
 */
function withoutCommentLines(text: string | undefined): string | undefined {
  if (text === undefined || text.includes('"""') || text.includes("'''")) return undefined;
  return text
    .split(/\r?\n/)
    .filter((line) => !/^[ \t]*(#|$)/.test(line))
    .join("\n");
}
