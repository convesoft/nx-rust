import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { installedNapiCli } from "./napi-cli";

/**
 * Follow installed dependencies from the crate's CLI, even when Nx has no
 * npm node for it. Number manifests in discovery order so cycles terminate
 * and two versions of a package keep their own edges without hashing paths.
 */
function dependencyHash(manifest: string): string {
  const hash = createHash("sha256");
  const ids = new Map([[manifest, 0]]);
  for (const file of ids.keys()) {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    if (typeof pkg.version !== "string" || !pkg.version) {
      throw new Error(`Cannot determine the package version in ${file}`);
    }
    const dependencies = {
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    };
    const from = createRequire(file);
    const edges = Object.keys(dependencies)
      .sort()
      .map((name) => {
        // A package can hide package.json behind its exports map.
        const folders = from.resolve.paths(name) ?? [];
        const folder = folders.find((dir) => existsSync(join(dir, name, "package.json")));
        if (folder === undefined) {
          return [name, null];
        }
        const child = realpathSync(join(folder, name, "package.json"));
        if (!ids.has(child)) {
          ids.set(child, ids.size);
        }
        return [name, ids.get(child)];
      });
    hash.update(JSON.stringify([pkg.name, pkg.version, edges]));
  }
  return hash.digest("hex");
}

/** The runtime input runs from the repository root with the crate's relative path. */
// @mara implements REQ-ARTIFACT-TARGETS
// @mara implements REQ-ARTIFACT-CACHE
function printNapiCli(): void {
  const cli = installedNapiCli(resolve(process.cwd(), process.argv[2] ?? "."));
  process.stdout.write(
    cli === undefined
      ? "@napi-rs/cli not installed\n"
      : `@napi-rs/cli ${cli.version} ${dependencyHash(cli.manifest)}\n`,
  );
}

printNapiCli();
