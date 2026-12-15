import type {
  ProjectConfiguration,
  ProjectGraph,
  ProjectGraphDependency,
  ProjectGraphExternalNode,
} from "@nx/devkit";
import { type ChildProcess, fork, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CargoCall, CargoWrapper } from "./cargo-wrapper";
import { loadsCompiledPlugin, pluginEntry, pluginPackage } from "./compiled-plugin";
import { testEnvironment } from "./environment";
import { repositoryFiles } from "./files";
import { copyFixture, FileChanges, FixtureName, pluginPackageName } from "./fixtures";
import { fakeNxPackage } from "./nx-package";
import { testRunSocketFolder } from "./test-run";

export interface FixtureGraph {
  projects: Record<string, ProjectConfiguration>;
  dependencies: ProjectGraphDependency[];
  externalNodes: Record<string, ProjectGraphExternalNode>;
}

export interface TaskHash {
  value: string;
  details: Record<string, unknown>;
}

export class GraphCreationError extends Error {
  constructor(
    message: string,
    readonly cargoCalls: CargoCall[],
    readonly errors: string[] = [],
    readonly output = "",
  ) {
    super(message);
    this.name = "GraphCreationError";
  }
}

const inspectScript = join(__dirname, "inspect-workspace.cjs");
const nxPackage = dirname(require.resolve("nx/package.json"));
const nxBin: string = JSON.parse(readFileSync(join(nxPackage, "package.json"), "utf8")).bin.nx;
const alternateScreen = "\x1b[?1049h";
const workspaceSkippedEntries = new Set([".git", "node_modules", ".nx"]);

interface InspectResult {
  ok: boolean;
  error?: string;
  errors?: string[];
  graph?: ProjectGraph;
  hashes?: Record<string, TaskHash>;
  files?: Record<string, string[]>;
  runtime?: Record<string, string[]>;
  globbed?: string[];
}

/** Temporary copy of a fixture wired to the plugin, Nx, and a logging {@link CargoWrapper}. */
export class FixtureWorkspace {
  readonly root: string;
  readonly cargo: CargoWrapper;
  private requests = 0;
  private customNx = false;

  private constructor(
    readonly fixture: FixtureName,
    private readonly base: string,
    private readonly sockets: string | undefined,
  ) {
    this.root = join(base, "repo");
    this.cargo = CargoWrapper.install(join(base, "cargo"));
  }

  static create(fixture: FixtureName, ...files: (FileChanges | undefined)[]): FixtureWorkspace {
    // Use realpath so paths match what cargo and Nx report on macOS where tmpdir is symlinked.
    const base = realpathSync(mkdtempSync(join(tmpdir(), `nx-rust-${fixture}-`)));
    const sockets = socketFolder();
    try {
      const workspace = new FixtureWorkspace(fixture, base, sockets);
      workspace.reset(...files);
      return workspace;
    } catch (error) {
      for (const folder of [base, sockets]) {
        if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
      }
      throw error;
    }
  }

  reset(...files: (FileChanges | undefined)[]): void {
    this.customNx = false;
    rmSync(this.root, { recursive: true, force: true });
    // Nx needs a root tsconfig to compile TS plugins (source plugin or discovery probe); placed before `files` so tests can override it.
    const tsconfig = {
      "tsconfig.base.json": `${JSON.stringify({ extends: join(__dirname, "..", "..", "tsconfig.lib.json") }, null, 2)}\n`,
    };
    copyFixture(this.fixture, this.root, {
      plugin: pluginEntry(),
      files: [tsconfig, ...files],
    });
    const modules = join(this.root, "node_modules");
    this.cargo.placeIn(join(modules, ".bin"));
    symlinkSync(nxPackage, join(modules, "nx"), "dir");
    const pluginLink = join(modules, ...pluginPackageName.split("/"));
    mkdirSync(dirname(pluginLink), { recursive: true });
    symlinkSync(pluginPackage(), pluginLink, "dir");
    this.cargo.clear();
  }

  useNx(version: string): void {
    this.customNx = true;
    const copy = join(this.base, `nx-${version}`);
    const nx = existsSync(copy) ? join(copy, "node_modules", "nx") : fakeNxPackage(copy, version);
    const link = join(this.root, "node_modules", "nx");
    rmSync(link, { force: true });
    symlinkSync(nx, link, "dir");
  }

  daemonLog(): string {
    const log = join(this.root, ".nx", "workspace-data", "d", "daemon.log");
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  }

  cargoCalls(): CargoCall[] {
    return this.cargo.calls(this.root);
  }

  files(): Record<string, string> {
    return Object.fromEntries(repositoryFiles(this.root, workspaceSkippedEntries));
  }

  async graph(env: Record<string, string | undefined> = {}): Promise<FixtureGraph> {
    return (await this.graphWithOutput(env)).graph;
  }

  async graphWithOutput(
    env: Record<string, string | undefined> = {},
  ): Promise<{ graph: FixtureGraph; output: string }> {
    const { result, output } = await this.inspectWithOutput({ command: "graph" }, env);
    if (!result.ok) {
      throw new GraphCreationError(result.error, this.cargoCalls(), result.errors, output);
    }
    return { graph: arrangeGraph(result.graph), output };
  }

  async hashTasks(
    tasks: string[],
    options: {
      env?: Record<string, string | undefined>;
      overrides?: Record<string, unknown>;
    } = {},
  ): Promise<Record<string, TaskHash>> {
    const result = await this.inspect(
      { command: "hash", tasks, overrides: options.overrides ?? {} },
      options.env ?? {},
    );
    if (!result.ok) {
      throw new Error(`Hashing ${tasks.join(", ")} in ${this.fixture} failed:\n${result.error}`);
    }
    return result.hashes;
  }

  async taskFiles(tasks: string[]): Promise<Record<string, string[]>> {
    const result = await this.inspect({ command: "files", tasks }, { NX_DAEMON: "false" });
    if (!result.ok || result.files === undefined) {
      throw new Error(
        `Listing the files of ${tasks.join(", ")} in ${this.fixture} failed:\n${result.error}`,
      );
    }
    return result.files;
  }

  async taskRuntimeInputs(tasks: string[]): Promise<Record<string, string[]>> {
    const result = await this.inspect({ command: "runtime", tasks }, { NX_DAEMON: "false" });
    if (!result.ok || result.runtime === undefined) {
      throw new Error(
        `Listing the runtime inputs of ${tasks.join(", ")} in ${this.fixture} failed:\n${result.error}`,
      );
    }
    return result.runtime;
  }

  async glob(globs: string[]): Promise<string[]> {
    const result = await this.inspect({ command: "glob", globs }, { NX_DAEMON: "false" });
    if (!result.ok || result.globbed === undefined) {
      throw new Error(
        `Nx's glob of ${globs.join(", ")} in ${this.fixture} failed:\n${result.error}`,
      );
    }
    return result.globbed;
  }

  nx(
    args: string[],
    env: Record<string, string | undefined> = {},
    cwd = ".",
  ): Promise<{ status: number | null; output: string }> {
    const wrapper = join(this.root, ".nx", "nxw.js");
    const cli = existsSync(wrapper) ? wrapper : join(this.root, "node_modules", "nx", nxBin);
    return run(process.execPath, [cli, ...args], {
      cwd: join(this.root, cwd),
      // Unset INIT_CWD from outer package manager so Nx generators use cwd.
      env: this.environment({ NX_TUI: "false", INIT_CWD: undefined, ...env }),
    });
  }

  /**
   * Runs Nx in a Linux pseudo-terminal (`timeout` + util-linux `script`).
   * Requires boolean `analytics` in `nx.json` so Nx 24 does not block on an interactive prompt;
   * sets `TERM=xterm-256color` so Nx's TUI auto-exits, and optional `stty` `size` to enable TUI.
   */
  async nxInTerminal(
    args: string[],
    env: Record<string, string | undefined> = {},
    seconds = 180,
    size?: { columns: number; rows: number },
  ): Promise<{ status: number | null; output: string; terminalUi: boolean }> {
    if (process.platform !== "linux") {
      throw new Error(`nxInTerminal runs on Linux only, through util-linux's script`);
    }
    const nxJson = join(this.root, "nx.json");
    if (typeof JSON.parse(readFileSync(nxJson, "utf8")).analytics !== "boolean") {
      throw new Error(
        `${nxJson} sets no "analytics", so Nx would ask for it in the terminal and wait`,
      );
    }
    const command = [process.execPath, join(this.root, "node_modules", "nx", nxBin), ...args]
      .map((word) => `'${word.split("'").join(`'"'"'`)}'`)
      .join(" ");
    const sized =
      size === undefined ? command : `stty cols ${size.columns} rows ${size.rows} && ${command}`;
    const { status, output } = await run(
      "timeout",
      ["-k", "5", String(seconds), "script", "-qfec", sized, "/dev/null"],
      {
        cwd: this.root,
        env: this.environment({
          NX_TUI: "false",
          INIT_CWD: undefined,
          TERM: "xterm-256color",
          ...env,
        }),
      },
    );
    return { status, output, terminalUi: output.includes(alternateScreen) };
  }

  remove(): void {
    if (this.sockets !== undefined) {
      removeSocketFolder(this.sockets);
    }
    if (process.env.NX_RUST_KEEP_FIXTURES) {
      console.log(`Kept the ${this.fixture} workspace in ${this.root}`);
      return;
    }
    rmSync(this.base, { recursive: true, force: true });
  }

  private async inspect(
    request: { command: string } & Record<string, unknown>,
    env: Record<string, string | undefined>,
  ): Promise<InspectResult> {
    return (await this.inspectWithOutput(request, env)).result;
  }

  // Eligible non-daemon, non-isolated calls reuse a persistent worker per Jest worker;
  // special cases (fake Nx, daemon, isolated plugin workers, custom plugins, .nx/installation) run one-shot.
  private async inspectWithOutput(
    request: { command: string } & Record<string, unknown>,
    env: Record<string, string | undefined>,
  ): Promise<{ result: InspectResult; output: string }> {
    const fullEnv = this.environment(env);
    if (canUseInspectWorker(this.root, this.customNx, env, fullEnv, request)) {
      return runInInspectWorker(this.root, fullEnv, request);
    }
    const directory = join(this.base, "requests");
    mkdirSync(directory, { recursive: true });
    const number = ++this.requests;
    const requestFile = join(directory, `${number}.request.json`);
    const resultFile = join(directory, `${number}.result.json`);
    writeFileSync(requestFile, JSON.stringify(request));
    const { status, output } = await run(
      process.execPath,
      [inspectScript, requestFile, resultFile],
      { cwd: this.root, env: fullEnv },
    );
    if (!existsSync(resultFile)) {
      throw new Error(
        `Nx exited with status ${status} in ${this.root} and reported nothing:\n${output}`,
      );
    }
    return { result: JSON.parse(readFileSync(resultFile, "utf8")), output };
  }

  private environment(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
    // Source plugin and discovery probe are CJS TypeScript, which Node type stripping cannot load; force swc.
    const base = testEnvironment({
      NX_PREFER_NODE_STRIP_TYPES: "false",
      NX_SOCKET_DIR: this.sockets,
      ...pluginsInNxProcess(env),
      ...env,
    });
    if (loadsCompiledPlugin()) {
      base.NODE_OPTIONS = [base.NODE_OPTIONS, "--enable-source-maps"].filter(Boolean).join(" ");
    }
    return this.cargo.environment(base);
  }
}

function arrangeGraph(graph: ProjectGraph): FixtureGraph {
  return {
    projects: Object.fromEntries(
      Object.entries(graph.nodes).map(([name, node]) => [name, node.data]),
    ),
    dependencies: Object.values(graph.dependencies)
      .flat()
      .sort(
        (a, b) =>
          a.source.localeCompare(b.source) ||
          a.target.localeCompare(b.target) ||
          a.type.localeCompare(b.type),
      ),
    externalNodes: graph.externalNodes ?? {},
  };
}

/** Env override to keep Nx's default isolated plugin workers alongside in-process runs. */
export const pluginWorkers: Readonly<Record<string, string>> = { NX_ISOLATE_PLUGINS: "true" };

// Load plugins in Nx's own process unless daemon or caller explicitly sets NX_ISOLATE_PLUGINS (~200 ms faster per graph).
function pluginsInNxProcess(env: Record<string, string | undefined>): Record<string, string> {
  return env.NX_DAEMON === "true" || "NX_ISOLATE_PLUGINS" in env
    ? {}
    : { NX_ISOLATE_PLUGINS: "false" };
}

const socketNameLength = 32;
// macOS Unix socket path limit (Linux allows 107).
const socketPathLimit = 103;

function socketFolder(): string | undefined {
  const parent = testRunSocketFolder();
  if (parent === undefined) return undefined;
  const folder = mkdtempSync(join(parent, "w-"));
  if (folder.length + 1 + socketNameLength <= socketPathLimit) return folder;
  rmSync(folder, { recursive: true, force: true });
  return undefined;
}

const socketWait = 5_000;

// Detached Nx workers/daemons remove their sockets up to ~1s after exit; retry rmSync if concurrent unlink leaves an empty dir.
function removeSocketFolder(folder: string): void {
  const deadline = Date.now() + socketWait;
  while (holdsEntries(folder) && Date.now() < deadline) {
    pause(10);
  }
  rmSync(folder, { recursive: true, force: true });
  while (existsSync(folder) && Date.now() < deadline) {
    pause(10);
    rmSync(folder, { recursive: true, force: true });
  }
}

function holdsEntries(folder: string): boolean {
  try {
    return readdirSync(folder).length > 0;
  } catch {
    return false;
  }
}

function pause(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export async function loadFixtureGraph(
  fixture: FixtureName,
  options: { files?: FileChanges; env?: Record<string, string | undefined> } = {},
): Promise<FixtureGraph & { cargoCalls: CargoCall[] }> {
  const workspace = FixtureWorkspace.create(fixture, options.files);
  try {
    const graph = await workspace.graph(options.env);
    return { ...graph, cargoCalls: workspace.cargoCalls() };
  } finally {
    workspace.remove();
  }
}

const colourCode = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function withoutColours(text: string): string {
  return text.replace(colourCode, "");
}

function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

// Persistent inspect-workspace worker, shared across all spec files in one Jest worker.
interface InspectWorkerState {
  worker: ChildProcess | undefined;
  nextId: number;
  exitHookRegistered: boolean;
  pending: Map<
    number,
    {
      resolve: (reply: { result: InspectResult; output: string }) => void;
      reject: (error: Error) => void;
    }
  >;
}

const inspectWorkerKey = Symbol.for("@convesoft/nx-rust.test.inspectWorker");

function inspectWorkerState(): InspectWorkerState {
  // Jest gives each spec file its own VM globalThis while sharing `process` across the worker.
  const holder = process as unknown as Record<symbol, InspectWorkerState | undefined>;
  let state = holder[inspectWorkerKey];
  if (state === undefined) {
    state = { worker: undefined, nextId: 0, exitHookRegistered: false, pending: new Map() };
    holder[inspectWorkerKey] = state;
  }
  return state;
}

function canUseInspectWorker(
  root: string,
  customNx: boolean,
  callerEnv: Record<string, string | undefined>,
  fullEnv: NodeJS.ProcessEnv,
  request: { command: string },
): boolean {
  if (
    customNx ||
    !loadsCompiledPlugin() ||
    callerEnv.NODE_OPTIONS !== undefined ||
    fullEnv.NX_DAEMON !== "false" ||
    fullEnv.NX_ISOLATE_PLUGINS !== "false" ||
    fullEnv.NX_WORKSPACE_ROOT_PATH !== undefined ||
    fullEnv.NX_CACHE_DIRECTORY !== undefined ||
    fullEnv.NX_WORKSPACE_DATA_DIRECTORY !== undefined ||
    existsSync(join(root, ".nx", "installation"))
  ) {
    return false;
  }
  if (request.command === "glob") return true;
  const nxJsonPath = join(root, "nx.json");
  if (!existsSync(nxJsonPath)) return false;
  try {
    const nxJson = JSON.parse(readFileSync(nxJsonPath, "utf8")) as {
      cacheDirectory?: unknown;
      tasksRunnerOptions?: unknown;
      plugins?: unknown;
    };
    if (nxJson.cacheDirectory !== undefined || nxJson.tasksRunnerOptions !== undefined) {
      return false;
    }
    const entry = pluginEntry();
    const plugins = nxJson.plugins;
    if (plugins !== undefined) {
      if (!Array.isArray(plugins)) return false;
      for (const item of plugins) {
        const plugin = typeof item === "string" ? item : (item as { plugin?: unknown })?.plugin;
        if (plugin !== entry) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function setWorkerRef(child: ChildProcess, active: boolean): void {
  const channel = (child as unknown as { channel?: { ref?: () => void; unref?: () => void } })
    .channel;
  if (active) {
    child.ref();
    channel?.ref?.();
  } else {
    child.unref();
    channel?.unref?.();
  }
}

function ensureInspectWorker(): ChildProcess {
  const state = inspectWorkerState();
  if (state.worker !== undefined && state.worker.connected && state.worker.exitCode === null) {
    return state.worker;
  }
  const child = fork(inspectScript, ["--worker"], {
    cwd: __dirname,
    execArgv: loadsCompiledPlugin() ? ["--enable-source-maps"] : [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  child.on("message", (reply: { id: number; result: InspectResult; output: string }) => {
    const entry = state.pending.get(reply.id);
    if (entry !== undefined) {
      state.pending.delete(reply.id);
      if (state.pending.size === 0) setWorkerRef(child, false);
      entry.resolve({ result: reply.result, output: reply.output });
    }
  });
  const failAll = (reason: string) => {
    if (state.worker === child) state.worker = undefined;
    for (const [id, entry] of state.pending) {
      state.pending.delete(id);
      entry.reject(new Error(reason));
    }
  };
  child.on("error", (error) => failAll(`inspect worker error: ${error.message}`));
  child.on("exit", (code, signal) =>
    failAll(`inspect worker exited unexpectedly (${signal ?? code ?? "unknown"})`),
  );
  if (!state.exitHookRegistered) {
    state.exitHookRegistered = true;
    const shutdown = () => {
      if (state.worker !== undefined && state.worker.exitCode === null) state.worker.kill();
    };
    process.once("beforeExit", shutdown);
    process.once("exit", shutdown);
  }
  state.worker = child;
  return child;
}

function runInInspectWorker(
  cwd: string,
  env: NodeJS.ProcessEnv,
  request: { command: string } & Record<string, unknown>,
): Promise<{ result: InspectResult; output: string }> {
  const state = inspectWorkerState();
  const child = ensureInspectWorker();
  const id = ++state.nextId;
  setWorkerRef(child, true);
  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    child.send({ id, cwd, env, request });
  });
}
