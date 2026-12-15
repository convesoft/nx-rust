import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { wasmTriple } from "../../src/graph/wasm";
import { testEnvironment } from "./environment";
import { copyFixtureFiles, type FixtureName } from "./fixtures";
import { testHost } from "./hakari";
import { testRunFolder } from "./test-run";
import { wasmTargetInstalled } from "./wasm";

export interface WarmedWorkspace {
  folder: string;
  builds: string[][];
}

/** Fixtures whose third-party dependencies are pre-built once per test run and cloned into each copy. */
export const warmBuilds: Partial<Record<FixtureName, () => WarmedWorkspace[]>> = {
  "napi-addons": () => [
    {
      folder: "rust",
      builds: [
        ["build", "--workspace"],
        ["build", "--workspace", "--target", testHost()],
      ],
    },
  ],
  "wasm-packages": () => [
    {
      folder: "rust",
      builds: [
        ["build", "--workspace"],
        ...(wasmTargetInstalled()
          ? [["build", "--lib", "--workspace", "--target", wasmTriple]]
          : []),
      ],
    },
  ],
};

export function placeWarmBuilds(fixture: FixtureName, destination: string): void {
  const workspaces = warmBuilds[fixture]?.();
  if (workspaces === undefined || testRunFolder() === undefined) {
    return;
  }
  const template = warmTemplate(fixture, workspaces);
  for (const { folder } of workspaces) {
    const target = join(template, ...folder.split("/"), "target");
    if (existsSync(target)) {
      // Reflink clone where supported (btrfs/APFS), copy elsewhere; workspace members were cleaned in buildTemplate.
      cpSync(target, join(destination, ...folder.split("/"), "target"), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        preserveTimestamps: true,
      });
    }
  }
}

const templateWait = 600_000;
const ownerlessLockGrace = 5_000;

/** Builds or reuses the run-shared warmed template for `fixture` under an atomic directory lock. */
export function warmTemplate(fixture: FixtureName, workspaces: WarmedWorkspace[]): string {
  const run = testRunFolder();
  if (run === undefined) {
    throw new Error("warmTemplate needs the folder of a test run (startTestRun).");
  }
  const folder = join(run, "fixture-builds");
  mkdirSync(folder, { recursive: true });
  const template = join(folder, fixture);
  const failed = join(folder, `${fixture}.failed`);
  const lock = join(folder, `${fixture}.lock`);
  const deadline = Date.now() + templateWait;
  for (;;) {
    if (existsSync(template)) return template;
    if (existsSync(failed)) throw new Error(readFileSync(failed, "utf8"));
    if (takeLock(lock)) {
      try {
        if (!existsSync(template) && !existsSync(failed)) {
          const building = `${template}.building-${process.pid}-${randomUUID()}`;
          try {
            buildTemplate(fixture, workspaces, building);
            renameSync(building, template);
          } catch (error) {
            const tmp = `${failed}.${process.pid}.${randomUUID()}`;
            writeFileSync(tmp, error instanceof Error ? error.message : String(error));
            renameSync(tmp, failed);
            rmSync(building, { recursive: true, force: true });
          }
        }
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`No template of ${fixture} after ${templateWait / 1000} s: ${lock} is held.`);
    }
    sleep(200);
  }
}

/**
 * Builds third-party crates into `template` and cleans all workspace members so fixture copies
 * still compile their own crates fresh while reusing pre-built registry dependencies.
 */
export function buildTemplate(
  fixture: FixtureName,
  workspaces: WarmedWorkspace[],
  template: string,
  env: NodeJS.ProcessEnv = testEnvironment(),
): void {
  if (existsSync(template)) {
    throw new Error(`${template} exists already.`);
  }
  copyFixtureFiles(fixture, template);
  for (const { folder, builds } of workspaces) {
    const cwd = join(template, ...folder.split("/"));
    const target = join(cwd, "target");
    const pinned: NodeJS.ProcessEnv = {
      ...env,
      CARGO_TARGET_DIR: target,
      CARGO_BUILD_TARGET_DIR: target,
      CARGO_BUILD_BUILD_DIR: target,
    };
    const cargo = (args: string[]): string => {
      const run = spawnSync("cargo", args, { cwd, env: pinned, encoding: "utf8" });
      if (run.status !== 0) {
        throw new Error(
          `The template build of ${fixture} failed: cargo ${args.join(" ")} in ${folder} exited with ${run.status ?? run.signal}.\n${run.stderr}`,
        );
      }
      return run.stdout;
    };
    const metadata = JSON.parse(cargo(["metadata", "--no-deps", "--format-version", "1"])) as {
      packages: { name: string }[];
      target_directory: string;
      build_directory?: string;
    };
    for (const directory of [metadata.target_directory, metadata.build_directory ?? target]) {
      if (resolve(directory) !== target) {
        throw new Error(
          `The template build of ${fixture} refuses to run: cargo would write to ${directory}, not to ${target}.`,
        );
      }
    }
    for (const args of builds) {
      cargo([...args, "--target-dir", target]);
    }
    const members = metadata.packages.flatMap(({ name }) => ["-p", name]);
    for (const selection of cleanSelections(builds)) {
      cargo(["clean", ...members, ...selection, "--target-dir", target]);
    }
  }
}

function cleanSelections(builds: string[][]): string[][] {
  const option = (args: string[], name: string): string[] => {
    const at = args.indexOf(name);
    return at < 0 ? [] : [name, args[at + 1]];
  };
  const selections = new Map<string, string[]>();
  for (const args of builds) {
    const profile = args.includes("--release") ? ["--release"] : option(args, "--profile");
    for (const triple of [[], option(args, "--target")]) {
      const selection = [...triple, ...profile];
      selections.set(JSON.stringify(selection), selection);
    }
  }
  return [...selections.values()];
}

function takeLock(lock: string): boolean {
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  if (isStaleLock(lock)) {
    rmSync(lock, { recursive: true, force: true });
  }
  return false;
}

function isStaleLock(lock: string): boolean {
  try {
    const pid = Number(readFileSync(join(lock, "pid"), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
  } catch {
    // Lock dir exists without pid file yet, or was just released.
  }
  try {
    return Date.now() - statSync(lock).mtimeMs > ownerlessLockGrace;
  } catch {
    return false;
  }
}

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
