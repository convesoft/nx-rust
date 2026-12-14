import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MissingToolError,
  missingToolMessage,
  OptionalToolId,
  optionalTools,
  requireTool,
  ToolContext,
  wasmTriple,
} from "../src/tools/optional-tools";
import {
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  taskCalls,
  ToolFolders,
  withoutColours,
} from "./harness";

// The check that the executors make when a task that runs a tool starts, over the same
// table of tools that init reports, and the
// tasks that run such a tool today, audit and deny, through the real Nx and
// cargo. The tasks of the artifact targets that miss their tools are
// in napi-build.spec.ts and wasm-build.spec.ts.

/** For each tool, what a test installs to make it present. */
const installs: Record<OptionalToolId, (tools: ToolFolders, root: string) => void> = {
  "cargo-nextest": (tools) => tools.install(tools.path, "cargo-nextest"),
  "cargo-affected": (tools) => tools.install(join(tools.cargoHome, "bin"), "cargo-affected"),
  "llvm-tools": (tools) => {
    tools.install(tools.path, "llvm-cov");
    tools.install(tools.path, "llvm-profdata");
  },
  "cargo-hakari": (tools) => tools.install(tools.path, "cargo-hakari"),
  "wasm-bindgen": (tools) => tools.install(tools.path, "wasm-bindgen"),
  "wasm-target": (tools) => {
    const sysroot = join(tools.base, "sysroot");
    mkdirSync(join(sysroot, "lib", "rustlib", wasmTriple), { recursive: true });
    tools.install(tools.path, "rustc", sysroot);
  },
  napi: (_tools, root) => {
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "napi"), "#!/bin/sh\n");
    chmodSync(join(bin, "napi"), 0o755);
  },
  "cargo-deny": (tools) => tools.install(tools.path, "cargo-deny"),
  "cargo-audit": (tools) => tools.install(join(tools.cargoHome, "bin"), "cargo-audit"),
};

describe("a task's check for the tool it runs", () => {
  let tools: ToolFolders;
  let root: string;
  let context: ToolContext;

  beforeEach(() => {
    tools = new ToolFolders();
    root = join(tools.base, "repo");
    mkdirSync(root);
    context = { workspaceRoot: root, workspaces: [{ root: "rust" }], env: tools.env() };
  });

  afterEach(() => tools.remove());

  it.each(optionalTools.map((tool) => [tool.id, tool] as const))(
    "fails without %s, naming the tool, what needs it and how to get it, and installs nothing",
    (id, tool) => {
      const neededBy = "the some-target target of the crate api";

      const error = (() => {
        try {
          requireTool(id, neededBy, context);
        } catch (e) {
          return e;
        }
        return undefined;
      })();

      expect(error).toBeInstanceOf(MissingToolError);
      const message = (error as Error).message;
      expect(message.toLowerCase()).toContain(tool.name.toLowerCase());
      expect(message).toContain(`but ${neededBy} needs it.`);
      expect(message).toContain(tool.install);
      expect(message).toBe(missingToolMessage(tool, [neededBy]));
      // Nothing was put where the check looks.
      expect(readdirSync(tools.path)).toEqual([]);
      expect(readdirSync(join(tools.cargoHome, "bin"))).toEqual([]);
    },
  );

  it.each(optionalTools.map((tool) => [tool.id] as const))("passes with %s installed", (id) => {
    installs[id](tools, root);

    expect(() => requireTool(id, "anything", context)).not.toThrow();
  });

  it("looks for the wasm target in the toolchain of the folder the task runs in", () => {
    // A rustc whose sysroot depends on the folder it runs in, as rustup's
    // does where a folder pins a toolchain.
    writeFileSync(join(tools.path, "rustc"), "#!/bin/sh\nprintf '%s\\n' \"$PWD/sysroot\"\n");
    chmodSync(join(tools.path, "rustc"), 0o755);
    const workspace = join(root, "rust");
    mkdirSync(join(workspace, "sysroot", "lib", "rustlib", wasmTriple), { recursive: true });

    expect(() =>
      requireTool("wasm-target", "the wasm-build target", { ...context, folder: workspace }),
    ).not.toThrow();
    expect(() => requireTool("wasm-target", "the wasm-build target", context)).toThrow(
      MissingToolError,
    );
  });
});

describe("a task whose tool is missing", () => {
  let tools: ToolFolders;
  let workspace: FixtureWorkspace;

  beforeEach(() => {
    // An empty PATH and Cargo home hide the tools that the machine has.
    tools = new ToolFolders();
    workspace = FixtureWorkspace.create("crate-shapes", { "rust/deny.toml": "" });
  });

  afterEach(() => {
    workspace.remove();
    tools.remove();
  });

  /** Runs a task of the workspace project in rust, by default with the hidden tools. */
  async function run(
    target: string,
    env: Record<string, string> = tools.env(),
    flags: string[] = [],
  ) {
    const { status, output } = await workspace.nx(
      ["run", `rust:${target}`, "--output-style=static", ...flags],
      env,
    );
    return { status, output: withoutColours(output) };
  }

  it.each<[string, OptionalToolId]>([["audit", "cargo-audit"]])(
    "fails %s before cargo runs, alone and in a batch, naming the tool, the target and how to get it, and installs nothing",
    async (target, id) => {
      const tool = optionalTools.find((candidate) => candidate.id === id)!;

      for (const flags of [[], ["--batch"]]) {
        const missing = await run(target, tools.env(), flags);

        expectStatus(missing, 1, JSON.stringify({ flags }));
        expect(missing.output).toContain(
          `rust:${target}: ${missingToolMessage(tool, [`the ${target} target of the Cargo workspace in rust`])}`,
        );
      }
      expect(taskCalls(workspace)).toEqual([]);
      expect(readdirSync(tools.path)).toEqual([]);
      expect(readdirSync(join(tools.cargoHome, "bin"))).toEqual([]);

      // The positive control: with a stand-in for the tool, the same task
      // runs cargo, so Nx replays nothing that the failed run left.
      installs[id](tools, workspace.root);
      const present = await run(target);

      expectStatus(present, 0);
      expect(present.output).not.toContain("is not installed");
      expect(taskCalls(workspace)).toEqual([
        { cwd: "rust", args: [target, ...(target === "deny" ? ["check"] : [])] },
      ]);
    },
    HARNESS_TIMEOUT,
  );

  // The test's runtime inputs need a shell and rustc, so PATH keeps the
  // machine's folders, less those that hold cargo-nextest; where that leaves
  // no shell, cargo or rustc, the check cannot hide nextest and is skipped.
});
