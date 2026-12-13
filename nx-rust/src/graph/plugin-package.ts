import type { NxJsonConfiguration, PluginConfiguration } from "@nx/devkit";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { nxRequirePaths } from "../compatibility/nx-bridge";
import type { PluginInput } from "./inputs";
import { napiCliPackage } from "./napi";
import { filesNxSees } from "./visibility";

/** The plugin's npm package name. */
export const pluginPackageName = "@convesoft/nx-rust";

// The folder of this package: `src/graph` is two levels below it, in the
// source and in the published package alike.
const packageFolder = join(__dirname, "..", "..");

/** Whether an entry names this plugin or resolves to its entry point. */
export function isThisPlugin(entry: PluginConfiguration, workspaceRoot: string): boolean {
  const plugin = typeof entry === "string" ? entry : entry?.plugin;
  if (plugin === pluginPackageName) {
    return true;
  }
  if (typeof plugin !== "string") {
    return false;
  }
  try {
    const resolved = require.resolve(plugin, { paths: nxRequirePaths(workspaceRoot) });
    return ownEntryPoints().has(realpathSync(resolved));
  } catch {
    return false;
  }
}

let entryPoints: Set<string> | undefined;

// The plugin's entry point, `src/index.js` in the built package and
// `src/index.ts` in the source tree.
function ownEntryPoints(): Set<string> {
  entryPoints ??= new Set(
    ["index.js", "index.ts"]
      .map((file) => join(__dirname, "..", file))
      .filter((path) => existsSync(path))
      .map((path) => realpathSync(path)),
  );
  return entryPoints;
}

/** The version in the plugin's own `package.json`. */
export function pluginVersion(): string {
  return JSON.parse(readFileSync(join(packageFolder, "package.json"), "utf8")).version;
}

/**
 * The npm inputs for the plugin and for the CLI used by `napi-build`.
 *
 * Naming a package without an npm node in `externalDependencies` fails
 * hashing. Only name packages listed in the lockfile that Nx analyses.
 * For the plugin, also check that Nx runs the installed copy. Otherwise
 * the `pluginVersion` option carries its version. The CLI always has a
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
  const option: PluginInput = { kind: "option", version: pluginVersion() };
  const lockfile = lockfileName(workspaceRoot, nxJson);
  if (
    !analysesLockfile(workspaceRoot, nxJson) ||
    lockfile === undefined ||
    !existsSync(join(workspaceRoot, lockfile)) ||
    !(await filesNxSees(workspaceRoot, [lockfile])).has(lockfile)
  ) {
    return { plugin: option, napiCliNode: false };
  }
  const contents = readFileSync(join(workspaceRoot, lockfile), "utf8");
  return {
    plugin:
      runsFromInstalledPackage(workspaceRoot) && listsPackage(lockfile, contents, pluginPackageName)
        ? { kind: "node", packageName: pluginPackageName }
        : option,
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

// Whether this module belongs to the package that the repository installs
// under the plugin's name. The installed package's `src` is the folder that
// this module's `src` resolves to; a plugin that `nx.json` names by path has
// another.
function runsFromInstalledPackage(workspaceRoot: string): boolean {
  try {
    const installed = dirname(
      require.resolve(`${pluginPackageName}/package.json`, { paths: [workspaceRoot] }),
    );
    return realpathSync(join(installed, "src")) === realpathSync(join(packageFolder, "src"));
  } catch {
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
