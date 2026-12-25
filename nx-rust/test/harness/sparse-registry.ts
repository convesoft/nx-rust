import { type ChildProcess, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { testEnvironment } from "./environment";
import {
  indexPath,
  packageRegistryCrate,
  type RegistryCrate,
  registryIndexEntry,
} from "./local-registry";
import type {
  IndexEntry,
  ParentMessage,
  RegistryUpload,
  ServerMessage,
} from "./registry-server.mjs";
import { testRunFolder } from "./test-run";

export type {
  IndexDependency,
  IndexEntry,
  PublishDependency,
  PublishMetadata,
  RegistryUpload,
} from "./registry-server.mjs";

const serverScript = join(__dirname, "registry-server.mts");
const serverTimeoutMs = 10_000;

export interface SeedOptions {
  /** Package with `cargo package` and serve its `.crate` file (otherwise downloads 404). */
  crateFile?: boolean;
  registry?: NamedRegistryName;
}

export const namedRegistries = ["alpha", "beta"] as const;
export type NamedRegistryName = (typeof namedRegistries)[number];

export interface NamedRegistry {
  name: NamedRegistryName;
  indexUrl: string;
  token: string;
}

export type CargoHomeKind = "default" | "no-default";

export interface RegistryEnvOptions {
  /** Pinned `CARGO_REGISTRY_DEFAULT` (main registry by default; `null` leaves it unset). */
  registryDefault?: string | null;
  home?: CargoHomeKind;
}

/**
 * Loopback sparse Cargo registry (`registry-server.mts`) with isolated Cargo homes
 * replacing crates.io and proxying HTTP to block external network access.
 */
export class SparseRegistry {
  static readonly registryName = "nx-rust-test";

  private static shared: SparseRegistry | undefined;
  private static sharedInUse = false;

  readonly cargoHome: string;
  readonly token: string;
  readonly url: string;
  readonly indexUrl: string;
  readonly named: Readonly<Record<NamedRegistryName, NamedRegistry>>;
  private readonly homes: Readonly<Record<CargoHomeKind, string>>;
  private readonly homeFiles: ReadonlyMap<string, string>;
  private child: ChildProcess | undefined;
  private exited: Promise<void>;

  private constructor(
    readonly base: string,
    tokens: { main: string; named: Record<NamedRegistryName, string> },
    child: ChildProcess,
    readonly port: number,
  ) {
    this.token = tokens.main;
    this.child = child;
    this.exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once("exit", () => resolve());
      }
    });
    this.url = `http://127.0.0.1:${port}`;
    this.indexUrl = `sparse+${this.url}/index/`;
    const named = Object.fromEntries(
      namedRegistries.map((name) => [
        name,
        { name, indexUrl: `sparse+${this.url}/${name}/index/`, token: tokens.named[name] },
      ]),
    ) as Record<NamedRegistryName, NamedRegistry>;
    // Frozen so tests sharing a registry cannot mutate it for the next test.
    this.named = Object.freeze(
      Object.fromEntries(
        Object.entries(named).map(([name, registry]) => [name, Object.freeze(registry)]),
      ),
    ) as Readonly<Record<NamedRegistryName, NamedRegistry>>;

    const name = SparseRegistry.registryName;
    const registries = [
      `[registries.${name}]`,
      `index = "${this.indexUrl}"`,
      "",
      ...namedRegistries.flatMap((other) => [
        `[registries.${other}]`,
        `index = "${named[other].indexUrl}"`,
        "",
      ]),
      "[source.crates-io]",
      `replace-with = "${name}"`,
      "",
      "# Every request goes through the registry, which refuses other hosts.",
      "[http]",
      `proxy = "${this.url}"`,
      "",
    ];
    const contents: Record<CargoHomeKind, string[]> = {
      default: ["[registry]", `default = "${name}"`, "", ...registries],
      "no-default": registries,
    };
    const folders: Record<CargoHomeKind, string> = {
      default: join(base, "home"),
      "no-default": join(base, "home-no-default"),
    };
    const homeFiles = new Map<string, string>();
    for (const kind of Object.keys(folders) as CargoHomeKind[]) {
      homeFiles.set(join(folders[kind], "config.toml"), contents[kind].join("\n"));
      homeFiles.set(
        join(folders[kind], "credentials.toml"),
        `[registries.${name}]\ntoken = "${tokens.main}"\n`,
      );
    }
    this.homeFiles = homeFiles;
    this.writeHomes();
    this.homes = folders;
    this.cargoHome = folders.default;
  }

  static async start(): Promise<SparseRegistry> {
    if (!process.features.typescript) {
      throw new Error(
        "The test registry's server is TypeScript that Node runs without its types, which needs Node 22.18 or later.",
      );
    }
    const base = realpathSync(mkdtempSync(join(testRunFolder() ?? tmpdir(), "registry-")));
    let child: ChildProcess | undefined;
    try {
      mkdirSync(join(base, "index"));
      const tokenOf = (name: string) => `${name}-${randomBytes(12).toString("hex")}`;
      const tokens = {
        main: tokenOf("nx-rust-test"),
        named: Object.fromEntries(namedRegistries.map((name) => [name, tokenOf(name)])) as Record<
          NamedRegistryName,
          string
        >,
      };
      const log = join(base, "server.log");
      const output = openSync(log, "a");
      try {
        child = fork(
          serverScript,
          [base, tokens.main, ...namedRegistries.map((name) => `${name}=${tokens.named[name]}`)],
          { execArgv: [], env: testEnvironment(), stdio: ["ignore", output, output, "ipc"] },
        );
      } finally {
        closeSync(output);
      }
      const port = await listening(child, log);
      const registry = new SparseRegistry(base, tokens, child, port);
      // Do not keep a test process alive if a test forgets to stop the registry.
      child.unref();
      child.channel?.unref();
      return registry;
    } catch (error) {
      child?.kill("SIGKILL");
      rmSync(base, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Env overrides for `testEnvironment`: strips outer Cargo registry/proxy/network vars
   * and pins the loopback proxy, registry indexes/tokens (`cargo:token` overrides any
   * global credential provider), and local-only git CLI fetches (`GIT_ALLOW_PROTOCOL=file`).
   */
  env(options: RegistryEnvOptions = {}): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {};
    for (const name of Object.keys(process.env)) {
      if (/^CARGO_(REGISTRY|REGISTRIES|SOURCE|HTTP|NET)_/.test(name) || /^no_proxy$/i.test(name)) {
        env[name] = undefined;
      }
    }
    const pins = (name: string, index: string, token: string) => {
      const prefix = `CARGO_REGISTRIES_${name.toUpperCase().replace(/-/g, "_")}`;
      return {
        [`${prefix}_INDEX`]: index,
        [`${prefix}_TOKEN`]: token,
        [`${prefix}_CREDENTIAL_PROVIDER`]: "cargo:token",
      };
    };
    const registryDefault =
      options.registryDefault === undefined ? SparseRegistry.registryName : options.registryDefault;
    return {
      ...env,
      CARGO_HOME: this.homes[options.home ?? "default"],
      CARGO_HTTP_PROXY: this.url,
      CARGO_NET_OFFLINE: "false",
      ...(registryDefault === null ? {} : { CARGO_REGISTRY_DEFAULT: registryDefault }),
      ...pins(SparseRegistry.registryName, this.indexUrl, this.token),
      ...Object.assign(
        {},
        ...namedRegistries.map((name) =>
          pins(name, this.named[name].indexUrl, this.named[name].token),
        ),
      ),
      CARGO_NET_GIT_FETCH_WITH_CLI: "true",
      GIT_ALLOW_PROTOCOL: "file",
    };
  }

  seed(crate: RegistryCrate, options: SeedOptions = {}): IndexEntry {
    const folder = this.folderOf(options.registry);
    if (this.index(crate.name, options.registry).some((entry) => entry.vers === crate.version)) {
      throw new Error(
        `The test registry ${options.registry ?? SparseRegistry.registryName} already has ${crate.name}@${crate.version}.`,
      );
    }
    let crateBytes = Buffer.alloc(0);
    if (options.crateFile) {
      crateBytes = readFileSync(
        packageRegistryCrate(
          crate,
          join(this.base, "sources", `${crate.name}-${crate.version}`),
          testEnvironment(this.env()),
        ),
      );
      const file = join(folder, "crates", crate.name.toLowerCase(), `${crate.version}.crate`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, crateBytes);
    }
    const entry = registryIndexEntry(crate, createHash("sha256").update(crateBytes).digest("hex"));
    const indexFile = join(folder, "index", ...indexPath(crate.name));
    mkdirSync(dirname(indexFile), { recursive: true });
    writeFileSync(indexFile, `${JSON.stringify(entry)}\n`, { flag: "a" });
    return entry;
  }

  index(name: string, registry?: NamedRegistryName): IndexEntry[] {
    return readLines(join(this.folderOf(registry), "index", ...indexPath(name)));
  }

  uploads(registry?: NamedRegistryName): RegistryUpload[] {
    return readLines(join(this.folderOf(registry), "uploads.jsonl"));
  }

  allUploads(): RegistryUpload[] {
    return [this.uploads(), ...namedRegistries.map((name) => this.uploads(name))].flat();
  }

  private folderOf(registry: NamedRegistryName | undefined): string {
    return registry === undefined ? this.base : join(this.base, "registries", registry);
  }

  async reset(): Promise<void> {
    const done = await this.ask({ type: "reset" }, "reset-done");
    if (done.error !== undefined) {
      throw new Error(`The test registry's server could not reset: ${done.error}`);
    }
    const emptied = ["crates", "uploads.jsonl", "registries"];
    const kept = new Set([
      "index",
      ...emptied,
      "server.log",
      ...Object.values(this.homes).map((home) => relative(this.base, home)),
    ]);
    for (const entry of readdirSync(this.base)) {
      if (!kept.has(entry)) {
        rmSync(join(this.base, entry), { recursive: true, force: true });
      }
    }
    for (const home of Object.values(this.homes)) {
      rmSync(home, { recursive: true, force: true });
    }
    this.writeHomes();

    const left = [
      ...emptied.filter((entry) => existsSync(join(this.base, entry))),
      ...readdirSync(join(this.base, "index")).map((entry) => `index/${entry}`),
    ];
    if (left.length > 0) {
      throw new Error(
        `The test registry's server left files of an earlier test after its reset: ${left.join(", ")}.`,
      );
    }
  }

  /** Stops the server while keeping its folder and Cargo homes until {@link remove}. */
  async stop(): Promise<void> {
    const child = this.child;
    if (child === undefined) {
      return;
    }
    this.child = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const timer = setTimeout(() => child.kill("SIGKILL"), serverTimeoutMs);
      try {
        if (child.connected) {
          child.send({ type: "stop" } satisfies ParentMessage);
        } else {
          child.kill();
        }
        await this.exited;
      } finally {
        clearTimeout(timer);
        child.unref();
      }
    }
  }

  async remove(): Promise<void> {
    await this.stop();
    if (!process.env.NX_RUST_KEEP_FIXTURES) {
      rmSync(this.base, { recursive: true, force: true });
    }
  }

  static async withShared<T>(test: (registry: SparseRegistry) => Promise<T>): Promise<T> {
    if (SparseRegistry.sharedInUse) {
      const own = await SparseRegistry.start();
      try {
        return await test(own);
      } finally {
        await own.remove();
      }
    }
    SparseRegistry.sharedInUse = true;
    try {
      let registry = SparseRegistry.shared;
      if (registry === undefined || registry.child === undefined || !registry.child.connected) {
        await registry?.remove();
        SparseRegistry.shared = undefined;
        registry = await SparseRegistry.start();
        SparseRegistry.shared = registry;
      } else {
        try {
          await registry.reset();
        } catch (error) {
          SparseRegistry.shared = undefined;
          try {
            await registry.remove();
          } catch {
            // Leave the reset error as the primary failure.
          }
          throw error;
        }
      }
      return await test(registry);
    } finally {
      SparseRegistry.sharedInUse = false;
    }
  }

  static async removeShared(): Promise<void> {
    const registry = SparseRegistry.shared;
    SparseRegistry.shared = undefined;
    await registry?.remove();
  }

  private writeHomes(): void {
    for (const [file, content] of this.homeFiles) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }

  private async ask<T extends ServerMessage["type"]>(
    message: ParentMessage,
    answer: T,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const child = this.child;
    if (child === undefined || !child.connected) {
      throw new Error("The test registry's server has stopped.");
    }
    child.channel?.ref();
    try {
      const answered = new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
        const onMessage = (reply: ServerMessage) => {
          if (reply.type === answer) {
            child.off("exit", onExit);
            child.off("message", onMessage);
            resolve(reply as Extract<ServerMessage, { type: T }>);
          }
        };
        const onExit = () => {
          child.off("message", onMessage);
          reject(new Error("The test registry's server exited."));
        };
        child.on("message", onMessage);
        child.once("exit", onExit);
      });
      child.send(message);
      return await answered;
    } finally {
      child.channel?.unref();
    }
  }
}

export function withSharedRegistry<T>(test: (registry: SparseRegistry) => Promise<T>): Promise<T> {
  return SparseRegistry.withShared(test);
}

export function removeSharedRegistry(): Promise<void> {
  return SparseRegistry.removeShared();
}

function listening(child: ChildProcess, log: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const fail = (reason: string) => {
      settle();
      const output = existsSync(log) ? readFileSync(log, "utf8") : "";
      reject(new Error(`The test registry's server ${reason}.${output ? `\n${output}` : ""}`));
    };
    const onMessage = (message: ServerMessage) => {
      if (message.type === "listening") {
        settle();
        resolve(message.port);
      } else if (message.type === "failed") {
        fail(`failed: ${message.message}`);
      }
    };
    const onError = (error: Error) => fail(`could not start: ${error.message}`);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      fail(`exited with ${signal ?? `code ${code}`}`);
    const timer = setTimeout(
      () => fail(`did not listen within ${serverTimeoutMs / 1000} seconds`),
      serverTimeoutMs,
    );
    child.on("message", onMessage);
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

function readLines<T>(file: string): T[] {
  if (!existsSync(file)) {
    return [];
  }
  const text = readFileSync(file, "utf8");
  // Ignore a trailing partial line the server is still writing.
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  return complete
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as T);
}
