import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CargoInvocation } from "../executors/cargo-invocation";
import { plainLine } from "../executors/cargo-output";

export type Registry = { kind: "crates-io" } | { kind: "named"; name: string };

export const cratesIo: Registry = { kind: "crates-io" };

// Used instead of `--registry` for crates.io: on Cargo 1.100, `cargo info` without either
// describes the workspace's own crate, and `--registry crates-io` is never passed.
export const cratesIoIndexArgument = "sparse+https://index.crates.io/";

const cratesIoIndexUrls = new Set([
  "https://github.com/rust-lang/crates.io-index",
  "sparse+https://index.crates.io/",
]);

export function registryNamed(name: string): Registry {
  return name === "crates-io" ? cratesIo : { kind: "named", name };
}

export function isCratesIoIndex(url: string | null | undefined): boolean {
  return url === null || url === undefined || cratesIoIndexUrls.has(url);
}

export function registryLabel(registry: Registry): string {
  return registry.kind === "crates-io" ? "crates.io" : `the registry \`${registry.name}\``;
}

export function registryKey(registry: Registry): string {
  return registry.kind === "crates-io" ? "crates-io" : `named:${registry.name}`;
}

export interface CapturedCargo {
  args: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

export function runCapturedCargo(
  invocation: CargoInvocation,
  env: NodeJS.ProcessEnv,
): Promise<CapturedCargo> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let output = "";
    const child = spawn("cargo", invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env === undefined ? env : { ...env, ...invocation.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      output += text;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      output += text;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      const message =
        error.code === "ENOENT"
          ? `cargo was not found on PATH (${error.message})`
          : `cargo could not be started: ${error.message}`;
      resolve({
        args: invocation.args,
        status: null,
        stdout,
        stderr: `${stderr}${message}\n`,
        output: `${output}${message}\n`,
      });
    });
    child.on("close", (status, signal) => {
      const stopped = signal === null ? "" : `cargo was stopped by ${signal}\n`;
      resolve({
        args: invocation.args,
        status,
        stdout,
        stderr: `${stderr}${stopped}`,
        output: `${output}${stopped}`,
      });
    });
  });
}

export type ShownRegistry =
  | { kind: "crates-io" }
  | { kind: "named"; name: string }
  | { kind: "other"; line: string }
  | { kind: "none" };

// @mara implements REQ-RELEASE
export function shownRegistry(stderr: string): ShownRegistry {
  const line = stderr
    .split("\n")
    .map((candidate) => plainLine(candidate).trim())
    .find((candidate) => /^Updating\b/.test(candidate));
  if (line === undefined) {
    return { kind: "none" };
  }
  if (line === "Updating crates.io index") {
    return { kind: "crates-io" };
  }
  const named = /^Updating `([^`]+)` index$/.exec(line);
  return named === null ? { kind: "other", line } : { kind: "named", name: named[1] };
}

export function shownLabel(shown: ShownRegistry): string {
  switch (shown.kind) {
    case "crates-io":
      return "crates.io";
    case "named":
      return `\`${shown.name}\``;
    case "other":
      return `"${shown.line}"`;
    case "none":
      return "no line that starts with Updating";
  }
}

export function showsRegistry(shown: ShownRegistry, registry: Registry): boolean {
  return registry.kind === "crates-io"
    ? shown.kind === "crates-io"
    : shown.kind === "named" && shown.name === registry.name;
}

export function registryFromProbe(
  list: readonly string[] | null,
  shown: ShownRegistry,
): Registry | undefined {
  if (list !== null && list.length === 1) {
    return registryNamed(list[0]);
  }
  if (list !== null && list.length > 1) {
    const entry = list.find((candidate) => showsRegistry(shown, registryNamed(candidate)));
    return entry === undefined ? undefined : registryNamed(entry);
  }
  if (shown.kind === "crates-io") {
    return cratesIo;
  }
  return shown.kind === "named" ? registryNamed(shown.name) : undefined;
}

export type Lookup =
  | { kind: "found" }
  | { kind: "missing" }
  | { kind: "unestablished"; shown: string; command: string; output: string }
  | { kind: "failed"; command: string; output: string };

export function lookupArguments(crate: string, version: string, registry: Registry): string[] {
  return [
    "info",
    `${crate}@${version}`,
    ...(registry.kind === "crates-io"
      ? ["--index", cratesIoIndexArgument]
      : ["--registry", registry.name]),
    "--locked",
  ];
}

export function readLookup(
  crate: string,
  version: string,
  registry: Registry,
  run: Pick<CapturedCargo, "status" | "stdout" | "stderr" | "output">,
): Lookup {
  const command = `cargo ${lookupArguments(crate, version, registry).join(" ")}`;
  const shown = shownRegistry(run.stderr);
  if (!showsRegistry(shown, registry)) {
    return { kind: "unestablished", shown: shownLabel(shown), command, output: run.output };
  }
  if (run.status === 0) {
    if (registry.kind === "named") {
      const line = run.stdout
        .split("\n")
        .map((candidate) => plainLine(candidate).trim())
        .find((candidate) => candidate.startsWith("version:"));
      const from = line === undefined ? null : /\(from registry `([^`]+)`\)/.exec(line);
      if (from === null || from[1] !== registry.name) {
        return {
          kind: "unestablished",
          shown: from === null ? `"${line ?? "no version: line"}"` : `\`${from[1]}\``,
          command,
          output: run.output,
        };
      }
    }
    return { kind: "found" };
  }
  if (run.status === 101 && run.output.includes(`could not find \`${crate}@${version}\``)) {
    return { kind: "missing" };
  }
  return { kind: "failed", command, output: run.output };
}

export async function lookUp(
  crate: string,
  version: string,
  registry: Registry,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Lookup> {
  const run = await runCapturedCargo({ args: lookupArguments(crate, version, registry), cwd }, env);
  return readLookup(crate, version, registry, run);
}

export type Probe =
  | { kind: "shown"; shown: ShownRegistry; output: string }
  | { kind: "failed"; output: string };

export function probeArguments(crate: string): string[] {
  return ["publish", "--dry-run", "--no-verify", "--locked", "-p", crate];
}

// Redirect CARGO_TARGET_DIR and CARGO_BUILD_BUILD_DIR to a temp dir: `cargo publish --dry-run`
// packages into its build directory and would otherwise overwrite existing or tracked files.
// @mara implements ADR-PUBLISH-REPLACED-CRATES-IO
export async function probeRegistry(
  crate: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Probe> {
  const folder = mkdtempSync(join(tmpdir(), "nx-rust-probe-"));
  try {
    const run = await runCapturedCargo(
      {
        args: probeArguments(crate),
        cwd,
        env: { CARGO_TARGET_DIR: folder, CARGO_BUILD_BUILD_DIR: folder },
      },
      env,
    );
    const shown = shownRegistry(run.stderr);
    return shown.kind === "none"
      ? { kind: "failed", output: run.output }
      : { kind: "shown", shown, output: run.output };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function publishArguments(
  crates: readonly string[],
  registry: Registry,
  dryRun: boolean,
): string[] {
  return [
    "publish",
    ...(dryRun ? ["--dry-run"] : []),
    "--locked",
    ...(registry.kind === "named" ? ["--registry", registry.name] : []),
    ...crates.flatMap((crate) => ["-p", crate]),
  ];
}

export function crateKey(name: string, version: string): string {
  return `${name}@${version}`;
}

export function uploadedCrates(output: string): Set<string> {
  const uploaded = new Set<string>();
  for (const match of plainLine(output).matchAll(/^\s*Uploaded (\S+) v(\S+) to /gm)) {
    uploaded.add(crateKey(match[1], match[2]));
  }
  return uploaded;
}

export function verifiedCrates(output: string): Set<string> {
  const verified = new Set<string>();
  let current: string | undefined;
  for (const raw of output.split("\n")) {
    const line = plainLine(raw);
    const verifying = /^\s*Verifying (\S+) v(\S+)/.exec(line);
    if (verifying !== null) {
      current = crateKey(verifying[1], verifying[2]);
      continue;
    }
    if (current !== undefined && /^\s*Finished /.test(line)) {
      verified.add(current);
      current = undefined;
      continue;
    }
    const uploading = /^\s*Uploading (\S+) v(\S+)/.exec(line);
    if (uploading !== null) {
      verified.add(crateKey(uploading[1], uploading[2]));
    }
  }
  return verified;
}

// Covers both Cargo 1.91 ("because --locked") and newer ("but --locked") wording.
export function refusedStaleLockfile(output: string): boolean {
  return (
    output.includes("because --locked was passed to prevent this") ||
    output.includes("but --locked was passed to prevent this")
  );
}

export function refusedUncommittedChanges(output: string): boolean {
  return /contain changes that were not yet committed into git/.test(output);
}

export function refusedPublishList(output: string): boolean {
  return /is not listed in the `package\.publish` value/.test(output);
}

export function refusedReplacedCratesIo(output: string): boolean {
  return /crates-io is replaced with/.test(output);
}
