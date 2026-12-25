import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hostTriple } from "../cargo/host-triple";
import { isRecord } from "../common";
import type { ArtifactSubject } from "./artifact-kinds";
import type { CargoWorkspace } from "./discovery";
import type { InputDefinition } from "./inputs";
import { leavesFolder } from "./real-path";
import { recordedInput, scriptInputCommand } from "./script-input";

export const napiCliPackage = "@napi-rs/cli";
export const napiLoaderFile = "index.js";
export const napiTypesFile = "index.d.ts";

export interface NapiAddon {
  addon?: string;
  host?: string;
}

function readNapiConfig(crateFolder: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(join(crateFolder, "package.json"), "utf8"));
    return isRecord(json) && isRecord(json.napi) ? json.napi : undefined;
  } catch {
    return undefined;
  }
}

/** Matches `readNapiConfig` of `@napi-rs/cli` 3 (`napi.name` before `napi.binaryName`, else `"index"`). */
export function napiBinaryName(crateFolder: string): string {
  const napi = readNapiConfig(crateFolder);
  if (typeof napi?.name === "string" && napi.name !== "") return napi.name;
  if (typeof napi?.binaryName === "string" && napi.binaryName !== "") return napi.binaryName;
  return "index";
}

/** `napi.dtsHeaderFile` from the crate's `package.json`: repo-relative inside the repo, absolute outside. */
export function napiHeaderFile(crateFolder: string, repositoryRoot: string): string | undefined {
  const file = readNapiConfig(crateFolder)?.dtsHeaderFile;
  if (typeof file !== "string" || file === "") return undefined;
  const path = resolve(crateFolder, file);
  const inside = relative(repositoryRoot, path);
  return inside === "" || leavesFolder(inside) ? path : inside.split(sep).join("/");
}

const nodeArchitectures: Readonly<Record<string, string>> = {
  x86_64: "x64",
  aarch64: "arm64",
  i686: "ia32",
  armv7: "arm",
  loongarch64: "loong64",
  riscv64gc: "riscv64",
  powerpc64le: "ppc64",
  powerpc64: "ppc64",
};

const nodePlatforms: Readonly<Record<string, string>> = {
  linux: "linux",
  freebsd: "freebsd",
  darwin: "darwin",
  windows: "win32",
  ohos: "openharmony",
};

/** Mirrors `parseTriple` in `@napi-rs/cli` 3; the executor fails the task if the installed CLI disagrees. */
export function platformArchAbi(triple: string): string {
  const parts = (triple.endsWith("eabi") ? `${triple.slice(0, -4)}-eabi` : triple).split("-");
  let [cpu, , sys, abi] = parts.length === 2 ? [parts[0], "", parts[1], undefined] : parts;
  if (abi === "android" || abi === "ohos") {
    sys = abi;
    abi = undefined;
  }
  const base = `${nodePlatforms[sys] ?? sys}-${nodeArchitectures[cpu] ?? cpu}`;
  return abi ? `${base}-${abi}` : base;
}

// Host triple memoized per graph computation (keyed by cache context) and workspace root.
const hosts = new WeakMap<object, Map<string, string | undefined>>();

export function napiAddon(
  subject: ArtifactSubject & { workspace: CargoWorkspace },
  memo: object,
): NapiAddon {
  const root = subject.workspace.report.workspace_root;
  let known = hosts.get(memo);
  if (known === undefined) {
    known = new Map();
    hosts.set(memo, known);
  }
  if (!known.has(root)) {
    known.set(root, hostTriple(root, process.env));
  }
  const host = known.get(root);
  if (host === undefined || subject.pkg === undefined) return {};
  return {
    addon: `${napiBinaryName(dirname(subject.pkg.manifest_path))}.${platformArchAbi(host)}.node`,
    host,
  };
}

export function napiOutputFiles(addon: NapiAddon): string[] {
  return [...(addon.addon === undefined ? [] : [addon.addon]), napiLoaderFile, napiTypesFile];
}

const napiCliScript = join(__dirname, "..", "tools", "print-napi-cli.js");

// @mara implements REQ-ARTIFACT-CACHE
export function napiInputs(root: string, napiCliNode: boolean, header?: string): InputDefinition[] {
  return [
    ...(napiCliNode ? [{ externalDependencies: [napiCliPackage] }] : []),
    { env: "npm_new_version" },
    {
      runtime: recordedInput(
        root,
        "napi-build",
        "napi cli",
        scriptInputCommand(napiCliScript, root),
      ),
    },
    ...(header === undefined || isAbsolute(header)
      ? []
      : [{ fileset: `{workspaceRoot}/${header}`, includeIgnored: true as const }]),
  ];
}
