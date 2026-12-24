import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { messageOf } from "../common";
import { metadataArguments, runMetadataSync } from "../cargo/metadata";
import { cargoHome } from "../cargo/redirections";
import { findExecutable, searchPath } from "../tools/optional-tools";
import { gitPrefix } from "./affected";
import { crateRootEnd, queryBaseline } from "./coverage-paths";

interface BinaryRoot {
  crate: string;
  /** nextest's id of the binary's own unit tests, which hold its crate root without starting it. */
  unitTests: string;
  /** The binary's crate root, relative to the top of the git repository. */
  path: string;
  /** Another target has the same crate root, which it files under its tests without any start. */
  shared: boolean;
}

/** Digest of the `cargo-affected` that cargo runs; its version does not tell two builds apart. */
export function collectorDigest(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = findExecutable("cargo-affected", [
    join(cargoHome(cwd, env), "bin"),
    ...searchPath(env, cwd),
  ]);
  try {
    return file && createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * Crates for whose every binary the baseline shows that a test's coverage reached the started
 * process (`ADR-AFFECTED-TESTS-WIDENING`). cargo-affected 0.4.1 leaves no such mark, and a build
 * that does so reports the same version, so the baseline itself has to show it.
 */
// @mara implements ADR-AFFECTED-TESTS-WIDENING
export function coveredExecutables(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): { crates: string[]; missing: string[] } | { problem: string } {
  try {
    const roots = binaryRoots(workspaceRoot, env);
    if ("problem" in roots) return roots;
    return queryBaseline(workspaceRoot, (connection) => {
      const started = connection.prepare(
        `SELECT 1 FROM test_regions WHERE source_file = ? AND line_start = 1 AND line_end = ${crateRootEnd} AND binary_id <> ? LIMIT 1`,
      );
      const missing = new Set(
        roots
          .filter((root) => root.shared || started.get(root.path, root.unitTests) === undefined)
          .map((root) => root.crate),
      );
      const all = [...new Set(roots.map((root) => root.crate))].sort();
      return {
        crates: all.filter((crate) => !missing.has(crate)),
        missing: [...missing].sort(),
      };
    });
  } catch (error) {
    return { problem: messageOf(error) };
  }
}

function binaryRoots(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): BinaryRoot[] | { problem: string } {
  const prefix = gitPrefix(workspaceRoot, env);
  if (typeof prefix !== "string") return prefix;
  const { report } = runMetadataSync(
    metadataArguments(join(workspaceRoot, "Cargo.toml")),
    workspaceRoot,
    env,
    (message) => new Error(message),
  );
  const root = report.workspace_root;
  if (root === undefined || report.packages === undefined) {
    return { problem: "cargo metadata printed no workspace_root or packages" };
  }
  const sources = report.packages.flatMap((pkg) => pkg.targets.map((target) => target.src_path));
  return report.packages.flatMap((pkg) =>
    pkg.targets.flatMap((target) =>
      target.kind.includes("bin") && target.src_path !== undefined
        ? [
            {
              crate: pkg.name,
              unitTests: `${pkg.name}::bin/${target.name}`,
              path: posix.join(prefix, relative(root, target.src_path).split(sep).join("/")),
              shared: sources.filter((source) => source === target.src_path).length > 1,
            },
          ]
        : [],
    ),
  );
}
