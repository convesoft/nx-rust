/**
 * Loopback sparse Cargo registry + publish server forked by `sparse-registry.ts`.
 * Node runs this directly with type stripping: erasable TS syntax and Node builtins only.
 * Args: `<folder> <token> [<name>=<token> ...]`, controlled over IPC.
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname, join } from "node:path";

export type ServerMessage =
  | { type: "listening"; port: number }
  | { type: "reset-done"; error?: string }
  | { type: "failed"; message: string };

export type ParentMessage = { type: "reset" } | { type: "stop" };

export interface PublishDependency {
  name: string;
  version_req: string;
  features: string[];
  optional: boolean;
  default_features: boolean;
  target: string | null;
  kind: "normal" | "build" | "dev";
  registry?: string | null;
  explicit_name_in_toml?: string | null;
}

export interface PublishMetadata {
  name: string;
  vers: string;
  deps: PublishDependency[];
  features: Record<string, string[]>;
  links?: string | null;
  rust_version?: string | null;
  [field: string]: unknown;
}

export interface IndexDependency {
  name: string;
  req: string;
  features: string[];
  optional: boolean;
  default_features: boolean;
  target: string | null;
  kind: "normal" | "build" | "dev";
  registry?: string | null;
  package?: string;
}

export interface IndexEntry {
  name: string;
  vers: string;
  deps: IndexDependency[];
  cksum: string;
  features: Record<string, string[]>;
  yanked: boolean;
  links?: string | null;
  rust_version?: string;
}

export interface RegistryUpload {
  registry: string | null;
  token: string;
  name: string;
  vers: string;
  metadata: PublishMetadata;
  cksum: string;
  crateFile: string;
  receivedAt: number;
}

function indexPath(name: string): string[] {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return [String(lower.length), lower];
  if (lower.length === 3) return ["3", lower[0], lower];
  return [lower.slice(0, 2), lower.slice(2, 4), lower];
}

function uploadEntry(metadata: PublishMetadata, cksum: string): IndexEntry {
  return {
    name: metadata.name,
    vers: metadata.vers,
    deps: metadata.deps.map((dependency) => ({
      name: dependency.explicit_name_in_toml ?? dependency.name,
      req: dependency.version_req,
      features: dependency.features,
      optional: dependency.optional,
      default_features: dependency.default_features,
      target: dependency.target,
      kind: dependency.kind,
      registry: dependency.registry ?? null,
      ...(dependency.explicit_name_in_toml ? { package: dependency.name } : {}),
    })),
    cksum,
    features: metadata.features,
    yanked: false,
    links: metadata.links ?? null,
    ...(metadata.rust_version ? { rust_version: metadata.rust_version } : {}),
  };
}

const crateName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const crateVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface Reply {
  status: number;
  type: string;
  body: string | Buffer;
}

function json(status: number, body: unknown): Reply {
  return { status, type: "application/json", body: JSON.stringify(body) };
}

class Refusal extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface ServerState {
  port: number;
  // Incremented on reset so in-flight uploads that started before a reset write nothing.
  generation: number;
}

class Registry {
  private readonly server: ServerState;
  readonly name: string | null;
  readonly prefix: string;
  private readonly folder: string;
  private readonly token: string;

  constructor(server: ServerState, name: string | null, folder: string, token: string) {
    this.server = server;
    this.name = name;
    this.prefix = name === null ? "" : `/${name}`;
    this.folder = folder;
    this.token = token;
  }

  async handle(request: IncomingMessage, path: string): Promise<Reply> {
    const [route] = path.split("?");
    if (request.method === "GET" && route === "/index/config.json") {
      const base = `http://127.0.0.1:${this.server.port}${this.prefix}`;
      return json(200, { dl: `${base}/api/v1/crates`, api: base });
    }
    if (request.method === "GET" && route.startsWith("/index/")) {
      return this.indexFile(route.slice("/index/".length));
    }
    const download = /^\/api\/v1\/crates\/([^/]+)\/([^/]+)\/download$/.exec(route);
    if (request.method === "GET" && download) {
      return this.download(download[1], download[2]);
    }
    if (request.method === "PUT" && route === "/api/v1/crates/new") {
      return this.publish(request);
    }
    throw new Refusal(404, `the test registry has nothing at ${request.method} ${route}`);
  }

  private indexFile(path: string): Reply {
    const segments = path.split("/");
    const name = segments.at(-1) ?? "";
    if (!crateName.test(name) || segments.join("/") !== indexPath(name).join("/")) {
      throw new Refusal(404, `no index file at ${path}`);
    }
    const file = join(this.folder, "index", ...segments);
    if (!existsSync(file)) {
      throw new Refusal(404, `no crate named ${name}`);
    }
    return { status: 200, type: "text/plain; charset=utf-8", body: readFileSync(file) };
  }

  private download(name: string, version: string): Reply {
    const file = join(this.folder, "crates", name.toLowerCase(), `${version}.crate`);
    if (!crateName.test(name) || !crateVersion.test(version) || !existsSync(file)) {
      throw new Refusal(404, `no file for ${name}@${version}`);
    }
    return { status: 200, type: "application/octet-stream", body: readFileSync(file) };
  }

  private async publish(request: IncomingMessage): Promise<Reply> {
    if (request.headers.authorization !== this.token) {
      throw new Refusal(403, "authentication failed: the test registry takes only its own token");
    }
    const generation = this.server.generation;
    let body: Buffer;
    try {
      body = await readBody(request);
    } catch (error) {
      // A reset closes the connection; what it cut off is not an error to log.
      if (generation !== this.server.generation) {
        throw new Refusal(503, "the test registry was reset during the upload");
      }
      throw error;
    }
    if (generation !== this.server.generation) {
      throw new Refusal(503, "the test registry was reset during the upload");
    }
    const { metadata, crate } = parseUpload(body);
    const key = versionKey(metadata.name, metadata.vers);
    if (this.indexed(metadata.name).has(key)) {
      // Match crates.io's duplicate-version message (without build metadata).
      throw new Refusal(
        400,
        `crate version \`${metadata.vers.split("+")[0]}\` is already uploaded`,
      );
    }
    const crateFile = join(
      this.folder,
      "crates",
      metadata.name.toLowerCase(),
      `${metadata.vers}.crate`,
    );
    mkdirSync(dirname(crateFile), { recursive: true });
    writeFileSync(crateFile, crate);
    const cksum = createHash("sha256").update(crate).digest("hex");
    const upload: RegistryUpload = {
      registry: this.name,
      token: request.headers.authorization ?? "",
      name: metadata.name,
      vers: metadata.vers,
      metadata,
      cksum,
      crateFile,
      receivedAt: Date.now(),
    };
    appendFileSync(join(this.folder, "uploads.jsonl"), `${JSON.stringify(upload)}\n`);
    const indexFile = join(this.folder, "index", ...indexPath(metadata.name));
    mkdirSync(dirname(indexFile), { recursive: true });
    appendFileSync(indexFile, `${JSON.stringify(uploadEntry(metadata, cksum))}\n`);
    return json(200, { warnings: { invalid_categories: [], invalid_badges: [], other: [] } });
  }

  private indexed(name: string): Set<string> {
    const file = join(this.folder, "index", ...indexPath(name));
    if (!existsSync(file)) {
      return new Set();
    }
    return new Set(
      readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const entry = JSON.parse(line) as IndexEntry;
          return versionKey(entry.name, entry.vers);
        }),
    );
  }

  reset(): void {
    for (const entry of ["index", "crates", "uploads.jsonl"]) {
      rmSync(join(this.folder, entry), { recursive: true, force: true });
    }
  }
}

/** Versions differing only in build metadata are identical to a registry. */
function versionKey(name: string, version: string): string {
  return `${name.toLowerCase().replace(/_/g, "-")}@${version.split("+")[0]}`;
}

/** Splits cargo publish wire format: u32le json len, json, u32le crate len, crate bytes. */
function parseUpload(body: Buffer): { metadata: PublishMetadata; crate: Buffer } {
  const invalid = new Refusal(400, "the upload is not in the format of cargo publish");
  if (body.length < 4) throw invalid;
  const jsonLength = body.readUInt32LE(0);
  if (body.length < 8 + jsonLength) throw invalid;
  const crateLength = body.readUInt32LE(4 + jsonLength);
  if (body.length !== 8 + jsonLength + crateLength) throw invalid;
  let metadata: PublishMetadata;
  try {
    metadata = JSON.parse(body.subarray(4, 4 + jsonLength).toString("utf8")) as PublishMetadata;
  } catch {
    throw invalid;
  }
  if (
    typeof metadata?.name !== "string" ||
    !crateName.test(metadata.name) ||
    typeof metadata.vers !== "string" ||
    !crateVersion.test(metadata.vers) ||
    !Array.isArray(metadata.deps)
  ) {
    throw invalid;
  }
  return { metadata, crate: body.subarray(8 + jsonLength) };
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

async function reply(
  server: ServerState,
  registries: readonly Registry[],
  request: IncomingMessage,
): Promise<Reply> {
  let path = request.url ?? "/";
  // Only requests for this server itself pass the proxy.
  if (!path.startsWith("/")) {
    let url: URL | undefined;
    try {
      url = new URL(path);
    } catch {
      // Not a URL.
    }
    if (url?.protocol !== "http:" || url.host !== `127.0.0.1:${server.port}`) {
      return json(403, {
        errors: [{ detail: `the test registry refuses to forward a request to ${path}` }],
      });
    }
    path = `${url.pathname}${url.search}`;
  }
  const registry =
    registries.find(
      (candidate) => candidate.prefix !== "" && path.startsWith(`${candidate.prefix}/`),
    ) ?? registries.find((candidate) => candidate.prefix === "");
  try {
    if (registry === undefined) {
      throw new Refusal(404, `the test registry has nothing at ${path}`);
    }
    return await registry.handle(request, path.slice(registry.prefix.length));
  } catch (error) {
    const status = error instanceof Refusal ? error.status : 500;
    if (status === 500) console.error(error);
    return json(status, { errors: [{ detail: (error as Error).message }] });
  }
}

function main(): void {
  const [folder, token, ...others] = process.argv.slice(2);
  if (!folder || !token || !process.send) {
    throw new Error("usage: registry-server.mts <folder> <token> [<name>=<token> ...], with IPC");
  }
  const tell = (message: ServerMessage) => process.send?.(message);
  const state: ServerState = { port: 0, generation: 0 };
  const registries = [
    new Registry(state, null, folder, token),
    ...others.map((spec) => {
      const [name, otherToken] = spec.split("=");
      if (!name || !otherToken || !crateName.test(name)) {
        throw new Error(`a further registry has to be given as <name>=<token>, not ${spec}`);
      }
      return new Registry(state, name, join(folder, "registries", name), otherToken);
    }),
  ];

  const server = createServer((request, response: ServerResponse) => {
    void reply(state, registries, request).then(({ status, type, body }) => {
      // Never reuse connections: a reset or keep-alive timeout could otherwise race with a request (nxr-04ezzm).
      response.writeHead(status, { "content-type": type, connection: "close" });
      response.end(body);
    });
  });
  // Refuse HTTPS CONNECT proxy tunnels to other hosts.
  server.on("connect", (_request: IncomingMessage, socket: Socket) => {
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });

  const reset = () => {
    state.generation += 1;
    server.closeAllConnections();
    for (const registry of registries) {
      registry.reset();
    }
    rmSync(join(folder, "registries"), { recursive: true, force: true });
    mkdirSync(join(folder, "index"));
  };
  const stop = () => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  process.on("message", (message: ParentMessage) => {
    if (message.type === "stop") {
      stop();
    } else if (message.type === "reset") {
      try {
        reset();
        tell({ type: "reset-done" });
      } catch (error) {
        tell({ type: "reset-done", error: (error as Error).message });
      }
    }
  });
  process.on("disconnect", stop);
  server.on("error", (error) => {
    tell({ type: "failed", message: error.message });
    process.exit(1);
  });
  server.listen(0, "127.0.0.1", () => {
    state.port = (server.address() as AddressInfo).port;
    tell({ type: "listening", port: state.port });
  });
}

main();
