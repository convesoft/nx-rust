import type { NxJsonConfiguration, PluginConfiguration } from "@nx/devkit";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { nxRequirePaths, resolveFromRepository } from "../compatibility/nx-bridge";
import type { PluginInput } from "./inputs";
import { napiCliPackage } from "./napi";
import { filesNxSees } from "./visibility";

/** The plugin's npm package name. */
export const pluginPackageName = "@convesoft/nx-rust";

// The folder of this package: `src/graph` is two levels below it, in the
// source and in the published package alike.
const packageFolder = join(__dirname, "..", "..");

/** Whether an entry names this plugin or resolves to the entry point of any installed copy. */
// @mara implements REQ-MULTI-WORKSPACE
export function isThisPlugin(entry: PluginConfiguration, workspaceRoot: string): boolean {
  const plugin = typeof entry === "string" ? entry : entry?.plugin;
  if (plugin === pluginPackageName) {
    return true;
  }
  if (typeof plugin !== "string") {
    return false;
  }
  try {
    const resolved = realpathSync(
      require.resolve(plugin, { paths: nxRequirePaths(workspaceRoot) }),
    );
    const folder = dirname(dirname(resolved));
    // The entry point is src/index.js in the built package and src/index.ts in the source tree.
    if (resolved !== join(folder, "src/index.js") && resolved !== join(folder, "src/index.ts")) {
      return false;
    }
    if (folder === packageFolder) {
      return true;
    }
    const name: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))?.name;
    return name === pluginPackageName;
  } catch {
    return false;
  }
}

function packageVersion(manifest: string): string | undefined {
  const version: unknown = JSON.parse(readFileSync(manifest, "utf8"))?.version;
  return typeof version === "string" && version.trim() !== "" ? version : undefined;
}

const packageSpecifier = `${pluginPackageName}/package.json`;

function rootPackageManifest(workspaceRoot: string): string | undefined {
  try {
    return require.resolve(packageSpecifier, { paths: [workspaceRoot] });
  } catch {
    return undefined;
  }
}

// Nx 24's readExecutorJson searches the root first. Graph plugins use
// installation-first resolution, and a path or alias can select another copy.
function pluginInput(workspaceRoot: string, listed: boolean): PluginInput {
  const unknownVersion: PluginInput = {
    kind: "uncached",
    reason:
      "nx-rust cannot determine the graph plugin and executor versions. Check the installed @convesoft/nx-rust packages",
  };
  try {
    const root = rootPackageManifest(workspaceRoot);
    const executor =
      root ??
      require.resolve(packageSpecifier, {
        paths: [
          workspaceRoot,
          dirname(resolveFromRepository("nx/src/command-line/run/executor-utils", workspaceRoot)),
          process.cwd(),
          ...nxRequirePaths(workspaceRoot),
        ],
      });
    const graph = join(packageFolder, "package.json");
    const graphVersion = packageVersion(graph);
    const samePackage = realpathSync(graph) === realpathSync(executor);
    const executorVersion = samePackage ? graphVersion : packageVersion(executor);
    if (graphVersion === undefined || executorVersion === undefined) {
      return unknownVersion;
    }
    const packageName = listed && root !== undefined ? pluginPackageName : undefined;
    if (samePackage && packageName !== undefined) {
      return { kind: "node", packageName };
    }
    return {
      kind: "option",
      version: samePackage ? graphVersion : JSON.stringify([graphVersion, executorVersion]),
      packageName,
    };
  } catch {
    return unknownVersion;
  }
}

/**
 * The npm inputs for the plugin and for the CLI used by `napi-build`.
 *
 * Naming a package without an npm node in `externalDependencies` fails
 * hashing. Only name packages listed in the lockfile that Nx analyses.
 * The root npm node covers the root package. For separate copies,
 * `pluginVersion` carries both versions. The CLI always has a
 * separate runtime input for the copy that the crate resolves.
 *
 * The lockfile counts as analysed as Nx's JS plugin decides it in Nx 24: the
 * `analyzeLockfile` of `pluginsConfig["@nx/js"]` in `nx.json`, which by
 * default is on wherever the repository root has a `package.json`; the
 * lockfile of the package manager that `nx.json` names or whose lockfile is
 * in the repository root, looked for in the order bun, yarn, pnpm, npm; and
 * only where Nx sees that file. The plugin establishes a listing in
 * `pnpm-lock.yaml`, `package-lock.json` and `yarn.lock`, not in bun's
 * lockfiles.
 */
// @mara implements REQ-INPUT-FILES
// @mara implements REQ-ARTIFACT-CACHE
export async function npmInputs(
  workspaceRoot: string,
  nxJson: NxJsonConfiguration | undefined,
): Promise<{ plugin: PluginInput; napiCliNode: boolean }> {
  const lockfile = lockfileName(workspaceRoot, nxJson);
  if (
    !analysesLockfile(workspaceRoot, nxJson) ||
    lockfile === undefined ||
    !existsSync(join(workspaceRoot, lockfile)) ||
    !(await filesNxSees(workspaceRoot, [lockfile])).has(lockfile)
  ) {
    return { plugin: pluginInput(workspaceRoot, false), napiCliNode: false };
  }
  const contents = readFileSync(join(workspaceRoot, lockfile), "utf8");
  return {
    plugin: pluginInput(workspaceRoot, listsPackage(lockfile, contents, pluginPackageName)),
    napiCliNode: listsPackage(lockfile, contents, napiCliPackage),
  };
}

/**
 * Whether a JS lockfile lists `name` as an npm package with a version from a
 * registry, for which Nx creates a node of that name: not as a workspace
 * package, a link or a local file.
 *
 * @param lockfile The lockfile's name: `pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`.
 */
export function listsPackage(lockfile: string, contents: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  switch (lockfile) {
    case "pnpm-lock.yaml": {
      // An override can name a version even when no importer installs it.
      // `'@scope/name@1.0.0':` (v9), `/@scope/name@1.0.0:` (v6), `/@scope/name/1.0.0:` (v5).
      const entry = new RegExp(`^  ['"]?/?${escaped}[@/]\\d`);
      let inPackages = false;
      for (const line of contents.split("\n")) {
        if (/^[^\s#]/.test(line)) {
          inPackages = line.startsWith("packages:");
        } else if (inPackages && entry.test(line)) {
          return true;
        }
      }
      return false;
    }
    case "package-lock.json": {
      try {
        const entry = JSON.parse(contents)?.packages?.[`node_modules/${name}`];
        return typeof entry?.version === "string" && !entry.link && !entry.inBundle;
      } catch {
        return false;
      }
    }
    case "yarn.lock":
      // `"@scope/name@^1.0.0":` (classic), `"@scope/name@npm:1.0.0":` (berry).
      return new RegExp(`^"?${escaped}@(npm:)?[\\^~>=<]*\\d`, "m").test(contents);
    default:
      return false;
  }
}

// Nx's `analyzeLockfile`, as `jsPluginConfig` in Nx 24 derives it, for a
// repository with an `nx.json`.
function analysesLockfile(workspaceRoot: string, nxJson: NxJsonConfiguration | undefined): boolean {
  const config = (
    nxJson?.pluginsConfig as Record<string, { analyzeLockfile?: boolean }> | undefined
  )?.["@nx/js"];
  if (config !== undefined) {
    return config.analyzeLockfile ?? true;
  }
  return existsSync(join(workspaceRoot, "package.json"));
}

// The lockfile that Nx's JS plugin reads, as `detectPackageManager` and
// `getLockFileName` in Nx 24 choose it.
function lockfileName(
  workspaceRoot: string,
  nxJson: NxJsonConfiguration | undefined,
): string | undefined {
  const byManager: Record<string, string> = {
    yarn: "yarn.lock",
    pnpm: "pnpm-lock.yaml",
    npm: "package-lock.json",
  };
  const named = nxJson?.cli?.packageManager;
  if (named !== undefined) {
    return byManager[named];
  }
  if (["bun.lockb", "bun.lock"].some((file) => existsSync(join(workspaceRoot, file)))) {
    return undefined;
  }
  return ["yarn.lock", "pnpm-lock.yaml", "package-lock.json"].find((file) =>
    existsSync(join(workspaceRoot, file)),
  );
}
