import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { findExecutable, testEnvironment } from "./environment";

export interface CargoCall {
  cwd: string;
  args: string[];
}

export type RecordedVariable = "RUSTUP_AUTO_INSTALL";

export interface CargoCallWithEnv extends CargoCall {
  env: Record<RecordedVariable, string | null>;
}

export function metadataCall(cwd: string, manifest: string): CargoCall {
  const path = manifest.startsWith("/") ? manifest : `{workspaceRoot}/${manifest}`;
  return {
    cwd,
    args: ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", path],
  };
}

export function workspaceCall(root: string): CargoCall {
  return metadataCall(root, root === "." ? "Cargo.toml" : `${root}/Cargo.toml`);
}

/**
 * Logging `cargo` shim (`log-cargo.sh` + `log-cargo.cjs` fallback) placed both on `PATH`
 * and in `node_modules/.bin` so it also precedes Node's folder in `nx:run-commands`.
 */
export class CargoWrapper {
  private constructor(
    readonly binDirectory: string,
    readonly logFile: string,
    readonly realCargo: string,
  ) {}

  static install(directory: string, env: NodeJS.ProcessEnv = testEnvironment()): CargoWrapper {
    const binDirectory = resolve(directory, "bin");
    const realCargo = findExecutable("cargo", env.PATH ?? "", binDirectory);
    if (!realCargo) {
      throw new Error(`The cargo wrapper found no cargo on PATH: ${env.PATH}`);
    }
    const logFile = resolve(directory, "cargo-calls.jsonl");
    const wrapper = new CargoWrapper(binDirectory, logFile, realCargo);
    wrapper.placeIn(binDirectory);
    writeFileSync(logFile, "");
    return wrapper;
  }

  placeIn(folder: string): void {
    const paths = new Map([
      ["NODE", process.execPath],
      ["SCRIPT", join(__dirname, "log-cargo.cjs")],
      ["CARGO", this.realCargo],
      ["CARGO_FOLDER", dirname(this.realCargo)],
      ["LOG", this.logFile],
    ]);
    const template = readFileSync(join(__dirname, "log-cargo.sh"), "utf8");
    const script = template.replace(/@([A-Z_]+)@/g, (placeholder, name: string) => {
      const path = paths.get(name);
      if (path === undefined) {
        throw new Error(`log-cargo.sh has an unknown placeholder: ${placeholder}`);
      }
      return `'${path.split("'").join(`'"'"'`)}'`;
    });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "cargo"), script, { mode: 0o755 });
  }

  environment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, PATH: [this.binDirectory, env.PATH].filter(Boolean).join(delimiter) };
  }

  calls(root?: string): CargoCall[] {
    return this.callsWithEnv(root).map(({ cwd, args }) => ({ cwd, args }));
  }

  callsWithEnv(root?: string): CargoCallWithEnv[] {
    const text = existsSync(this.logFile) ? readFileSync(this.logFile, "utf8") : "";
    const calls: CargoCallWithEnv[] = text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
    if (root === undefined) return calls;
    return calls.map(({ cwd, args, env }) => ({
      cwd: relative(root, cwd) || ".",
      args: args.map((arg) =>
        arg
          .split(root)
          .join("{workspaceRoot}")
          .replace(/(\.nx-rust-stage\/)\d+-\d+/g, "$1{stage}"),
      ),
      env,
    }));
  }

  clear(): void {
    writeFileSync(this.logFile, "");
  }
}

export const probeExecutor = "cargo-probe-executor:cargo";

export function cargoProbeProject(name: string): string {
  return JSON.stringify({
    name,
    targets: {
      "probe-command": {
        executor: "nx:run-commands",
        options: { command: "command -v cargo && cargo --version", cwd: "{projectRoot}" },
      },
      "probe-executor": { executor: probeExecutor },
    },
  });
}

export function installProbeExecutor(root: string): void {
  cpSync(join(__dirname, "probe-executor"), join(root, "node_modules", "cargo-probe-executor"), {
    recursive: true,
  });
}

export interface CargoHold {
  env: Record<string, string>;
  held(timeout?: number): Promise<void>;
  release(): void;
  remove(): void;
}

/** Pauses `cargo <subcommand>` inside the wrapper before (or `after`) running the real cargo. */
export function holdCargo(
  subcommand: string,
  options: { after?: boolean; when?: { name: string; value: string } } = {},
): CargoHold {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-hold-")));
  const parts = [
    subcommand,
    folder,
    ...(options.after === true || options.when !== undefined
      ? [options.after === true ? "after" : "before"]
      : []),
    ...(options.when === undefined ? [] : [`${options.when.name}=${options.when.value}`]),
  ];
  return {
    env: { NX_RUST_TEST_HOLD_CARGO: parts.join("|") },
    async held(timeout = 60_000) {
      for (const start = Date.now(); !existsSync(join(folder, "held"));) {
        if (Date.now() - start > timeout) {
          throw new Error(`No cargo ${subcommand} reached the hold in ${folder}.`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    release: () => writeFileSync(join(folder, "release"), ""),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}
