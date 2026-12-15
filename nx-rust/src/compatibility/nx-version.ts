import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorCode, formatList, messageOf } from "../common";
import { resolveFromRepository } from "./nx-bridge";

const packageName = "@convesoft/nx-rust";

export const allowUnsupportedNxVariable = "NX_RUST_ALLOW_UNSUPPORTED_NX";

// Two folders up in both nx-rust/src/compatibility and dist/nx-rust/src/compatibility.
const pluginPackageJson = join(__dirname, "..", "..", "package.json");

let supportedMajors: readonly number[] | undefined;

export function supportedNxMajors(): readonly number[] {
  if (supportedMajors === undefined) {
    let range: unknown;
    try {
      range = JSON.parse(readFileSync(pluginPackageJson, "utf8"))?.peerDependencies?.nx;
    } catch (error) {
      throw brokenPackage(`its package.json could not be read (${reason(error)})`);
    }
    if (typeof range !== "string") {
      throw brokenPackage("its package.json has no peer dependency range on nx");
    }
    supportedMajors = majorsOfRange(range);
  }
  return supportedMajors;
}

/** Parses major versions from `||`-separated ranges like `^24`, `^24.1.0`, `24`, `24.x`, `24.x.x`. */
export function majorsOfRange(range: string): number[] {
  const majors = range.split("||").map((alternative) => {
    const match = /^\^?(\d+)(?:\.(?:\d+|x)){0,2}$/.exec(alternative.trim());
    if (match === null || (!alternative.trim().startsWith("^") && /\.\d/.test(alternative))) {
      throw brokenPackage(`it cannot read the peer dependency range on nx "${range}"`);
    }
    return Number(match[1]);
  });
  return [...new Set(majors)].sort((a, b) => a - b);
}

/** "Nx 24", "Nx 24 and 25" or "Nx 23, 24 and 25". */
export function describeNxMajors(majors: readonly number[]): string {
  return `Nx ${formatList(majors.map(String))}`;
}

export interface InstalledNx {
  version: string;
  major: number;
}

// @mara implements REQ-DIAGNOSTICS
export function installedNx(workspaceRoot: string): InstalledNx {
  const unreadable = (problem: string) =>
    new Error(
      [
        `nx-rust could not read the version of the Nx installed in this repository: ${problem}.`,
        `This version of ${packageName} supports ${describeSupportedNx()}. Reinstall nx, or install a supported version of it, then run the command again.`,
      ].join("\n"),
    );
  let packageJson: string;
  try {
    packageJson = resolveFromRepository("nx/package.json", workspaceRoot);
  } catch (error) {
    if (errorCode(error) !== "MODULE_NOT_FOUND") {
      // Node.js could not read the package.json it found, and names it.
      throw unreadable(reason(error).replace(/\.$/, ""));
    }
    throw new Error(
      [
        `nx-rust could not find the nx package installed in ${workspaceRoot}: ${reason(error)}.`,
        `This version of ${packageName} supports ${describeSupportedNx()}. Install a supported version of nx in the repository, then run the command again.`,
      ].join("\n"),
    );
  }
  let version: unknown;
  try {
    version = JSON.parse(readFileSync(packageJson, "utf8"))?.version;
  } catch (error) {
    throw unreadable(`${packageJson} could not be read (${reason(error)})`);
  }
  const major = typeof version === "string" ? /^(\d+)\./.exec(version)?.[1] : undefined;
  if (typeof version !== "string" || major === undefined) {
    throw unreadable(`${packageJson} gives the version ${JSON.stringify(version)}`);
  }
  return { version, major: Number(major) };
}

function describeSupportedNx(): string {
  try {
    return describeNxMajors(supportedNxMajors());
  } catch {
    return "the Nx majors that the peer dependency range on nx in its package.json names";
  }
}

export type NxVerdict =
  | { kind: "supported" }
  | { kind: "error"; message: string }
  | { kind: "warning"; message: string };

// @mara implements REQ-COMPATIBILITY
export function nxVerdict(
  installed: InstalledNx,
  supported: readonly number[],
  env: NodeJS.ProcessEnv,
): NxVerdict {
  if (supported.includes(installed.major)) {
    return { kind: "supported" };
  }
  const supportedNx = describeNxMajors(supported);
  const found = `Nx ${installed.version}, which is installed in this repository`;
  const allow = env[allowUnsupportedNxVariable];
  if (installed.major < Math.min(...supported)) {
    return {
      kind: "error",
      message: [
        `nx-rust does not support ${found}: this version of ${packageName} supports ${supportedNx}.`,
        `Upgrade Nx to a supported version with \`nx migrate\`, or use a version of ${packageName} that supports Nx ${installed.major}.`,
        ...(allow === undefined
          ? []
          : [
              `${allowUnsupportedNxVariable} applies only to Nx majors newer than the supported ones.`,
            ]),
      ].join("\n"),
    };
  }
  const untested = `nx-rust has not been checked with ${found}: this version of ${packageName} supports ${supportedNx}.`;
  if (allow === "true") {
    return {
      kind: "warning",
      message: [
        untested,
        `It continues because ${allowUnsupportedNxVariable} is true, but nobody has checked its cache keys and batching on Nx ${installed.major}. Use a version of ${packageName} that supports Nx ${installed.major} once there is one.`,
      ].join("\n"),
    };
  }
  return {
    kind: "error",
    message: [
      untested,
      `Use a version of ${packageName} that supports Nx ${installed.major}, or set ${allowUnsupportedNxVariable}=true to try this one with Nx ${installed.major}: nobody has checked its cache keys and batching on that major.`,
      ...(allow === undefined
        ? []
        : [
            `${allowUnsupportedNxVariable} is ${JSON.stringify(allow)}; only the value true turns this error into a warning.`,
          ]),
    ].join("\n"),
  };
}

export function nxVerdictFor(workspaceRoot: string, env: NodeJS.ProcessEnv): NxVerdict {
  return nxVerdict(installedNx(workspaceRoot), supportedNxMajors(), env);
}

// Throws on load for unsupported Nx even if no hook runs; warnings are deferred to checkNxForGraph.
export function checkNxOnLoad(): void {
  const verdict = nxVerdictFor(nxWorkspaceRoot(process.cwd(), process.env), process.env);
  if (verdict.kind === "error") {
    throw new Error(verdict.message);
  }
}

const warnedComputations = new WeakSet<object>();

// Re-checks per graph computation because the Nx daemon keeps loaded plugins across env changes.
export function checkNxForGraph(workspaceRoot: string, computation: object): string | undefined {
  const verdict = nxVerdictFor(workspaceRoot, process.env);
  if (verdict.kind === "error") {
    throw new Error(verdict.message);
  }
  if (verdict.kind !== "warning") {
    return undefined;
  }
  if (!warnedComputations.has(computation)) {
    warnedComputations.add(computation);
    console.warn(verdict.message);
  }
  return verdict.message;
}

/** Matches Nx 24's `workspaceRootInner` resolution from `folder`. */
export function nxWorkspaceRoot(folder: string, env: NodeJS.ProcessEnv): string {
  if (env.NX_WORKSPACE_ROOT_PATH) {
    return env.NX_WORKSPACE_ROOT_PATH;
  }
  let candidate = folder;
  for (let dir = folder; ; dir = dirname(dir)) {
    if (["nx.json", "nx", "nx.bat"].some((name) => existsSync(join(dir, name)))) {
      return dir;
    }
    if (existsSync(join(dir, "node_modules", "nx", "package.json"))) {
      candidate = dir;
    }
    if (dirname(dir) === dir) {
      return candidate;
    }
  }
}

function brokenPackage(problem: string): Error {
  return new Error(
    `${packageName} cannot tell which Nx versions it supports: ${problem}. Reinstall the package, and if that does not help, please report this at https://github.com/convesoft/nx-rust/issues.`,
  );
}

// Node.js appends the require stack on subsequent lines of MODULE_NOT_FOUND errors.
function reason(error: unknown): string {
  return messageOf(error).split("\n")[0];
}
