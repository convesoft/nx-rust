import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enabledFeatures } from "../src/executors/build-records";
import {
  applyFileChanges,
  Env,
  expectStatus,
  FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  inFixture,
  LocalRegistry,
  runNx,
  taskCalls,
  testEnvironment,
  workspaceArgs,
} from "./harness";

// Checks build inputs with real Nx
// runs of the plugin's executor and a real cargo, and that the check fails
// the build of no fixture whose crates read only files their inputs cover.
//
// In undeclared-files, reader's build script names shared/proto.txt and the
// folder shared/assets, and its library includes shared/banner.txt; multi's
// binary two includes shared/tool.txt, and three, which requires the
// feature extra, shared/extra.txt; macros (a proc macro) includes
// shared/macro.txt, plain (an rlib) shared/plain.txt, and the binaries cli
// of cola and colb shared/cli.txt. Nothing declares them.

/** The first line of the check's failure message, without the task. */
const failure = "cargo build read files in the repository that none of the task's inputs covers";

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

function restored(output: string, task: string): boolean {
  return new RegExp(`nx run ${task}\\s+${hit}`).test(output);
}

/** Runs Nx with static output, after forgetting the logged cargo calls. */
function nx(
  workspace: FixtureWorkspace,
  args: string[],
  env: Env = {},
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args, env);
}

/** The arguments of the cargo calls of tasks other than the lockfile task. */
function cargoCalls(workspace: FixtureWorkspace): string[] {
  return taskCalls(workspace).map((call) => call.args.join(" "));
}

/** The files that the failure message lists for a crate, as its lines show them. */
function listedFiles(output: string, crate: string): string[] {
  const lines = output.split("\n").map((line) => line.trim());
  const start = lines.indexOf(`The crate ${crate} read:`);
  if (start === -1) {
    return [];
  }
  const listed: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("- ")) {
      break;
    }
    listed.push(line.slice(2));
  }
  return listed;
}

/** The `fileInputs` line that the failure message shows. */
function shownLine(output: string): string | undefined {
  return /^\s*(fileInputs = \[.*\])\s*$/m.exec(output)?.[1];
}

/** A change that adds `lines` to a crate's `[package.metadata.nx]`, which it lacks. */
function crateTable(...lines: string[]): (manifest: string | undefined) => string {
  return (manifest = "") => `${manifest}\n[package.metadata.nx]\n${lines.join("\n")}\n`;
}

/** The triple that rustc builds for by default here. */
function hostTriple(): string {
  const output = execFileSync("rustc", ["-vV"], { env: testEnvironment(), encoding: "utf8" });
  const host = /^host: (\S+)$/m.exec(output)?.[1];
  if (host === undefined) {
    throw new Error(`rustc -vV names no host:\n${output}`);
  }
  return host;
}

function read(workspace: FixtureWorkspace, path: string): string {
  return readFileSync(join(workspace.root, path), "utf8");
}

describe("the check of a build's dependency files", () => {
  it(
    "fails no build of the fixture declared-files, whose crates read only files their inputs cover",
    async () => {
      await inFixture("declared-files", undefined, async (workspace) => {
        const { status, output } = await nx(workspace, ["run-many", "-t", "build"]);
        expect(output).not.toContain(failure);
        expectStatus({ status, output }, 0);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BUILD-INPUT-CHECK
  it(
    "fails a build that read undeclared files, runs and fails again, replays the failure with NX_CACHE_FAILURES, and passes with the line it shows",
    async () => {
      await inFixture("undeclared-files", undefined, async (workspace) => {
        const files = [
          "shared/assets/logo.txt, in the folder shared/assets, which cargo records as a whole",
          "shared/banner.txt",
          "shared/proto.txt",
        ];
        const line =
          'fileInputs = ["../../../shared/assets/logo.txt", "../../../shared/banner.txt", "../../../shared/proto.txt"]';
        const first = await nx(workspace, ["run", "reader:build"]);
        expectStatus(first, "nonzero");
        expect(first.output).toContain(`reader:build: ${failure}`);
        expect(listedFiles(first.output, "reader")).toEqual(files);
        expect(first.output).toContain(
          "the [package.metadata.nx] table of rust/crates/reader/Cargo.toml",
        );
        expect(shownLine(first.output)).toBe(line);
        expect(first.output).toContain(
          'A pattern for the folder shared/assets, "../../../shared/assets/**", also covers the files that are added to it later.',
        );

        // A batch runs the check after its group's command, and fails alike;
        // nothing was stored, so cargo runs again, compiling nothing.
        const inBatch = await nx(workspace, ["run", "reader:build", "--batch"]);
        expectStatus(inBatch, "nonzero");
        expect(cargoCalls(workspace)).toEqual([workspaceArgs("build").join(" ")]);
        expect(inBatch.output).not.toContain("Compiling");
        expect(inBatch.output).toContain(`reader:build: ${failure}`);
        expect(listedFiles(inBatch.output, "reader")).toEqual(files);

        // With NX_CACHE_FAILURES, Nx stores the failure and replays it.
        const env = { NX_CACHE_FAILURES: "true" };
        const stored = await nx(workspace, ["run", "reader:build"], env);
        expectStatus(stored, "nonzero");
        expect(cargoCalls(workspace)).toEqual([workspaceArgs("build").join(" ")]);
        const replayed = await nx(workspace, ["run", "reader:build"], env);
        expectStatus(replayed, "nonzero");
        // Nx 24 marks no replayed failure as restored: cargo did not run.
        expect(cargoCalls(workspace)).toEqual([]);
        expect(listedFiles(replayed.output, "reader")).toEqual(files);

        // The line that the message shows covers the files and changes the key.
        applyFileChanges(workspace.root, { "rust/crates/reader/Cargo.toml": crateTable(line) });
        const declared = await nx(workspace, ["run", "reader:build"], env);
        expect(declared.output).not.toContain(failure);
        expectStatus(declared, 0);
        expect(cargoCalls(workspace)).toEqual([workspaceArgs("build").join(" ")]);
        const next = await nx(workspace, ["run", "reader:build"]);
        expectStatus(next, 0);
        expect(restored(next.output, "reader:build")).toBe(true);
        expect(cargoCalls(workspace)).toEqual([]);
      });
    },
    HARNESS_TIMEOUT,
  );

  it("turns on the crate's features as cargo resolves them", () => {
    // What cargo 1.100.0 and 1.91.0 built of p's binaries need-a (requires
    // a), need-b (b), need-chain3 (chain3) and need-full (full), with a, b
    // and c optional and only c hidden by dep:c, on 14 November 2026.
    const table = {
      a: ["dep:a"],
      b: ["dep:b"],
      chain1: ["chain2"],
      chain2: ["chain3"],
      chain3: [],
      deep: ["full"],
      default: ["chain1"],
      full: ["a/x"],
      viadep: ["dep:c"],
      weak: ["b?/x"],
    };
    const optional = ["a", "b", "c"];
    const binaries = ["a", "b", "chain3", "full"];
    const built = (selection: Parameters<typeof enabledFeatures>[2]) => {
      const enabled = enabledFeatures("p", table, selection, optional);
      return binaries.filter((required) => enabled.has(required));
    };
    expect(built({})).toEqual(["chain3"]);
    expect(built({ noDefaultFeatures: true })).toEqual([]);
    expect(built({ allFeatures: true })).toEqual(["a", "b", "chain3", "full"]);
    expect(built({ features: ["full"] })).toEqual(["a", "chain3", "full"]);
    expect(built({ features: ["a/x"] })).toEqual(["a", "chain3"]);
    expect(built({ features: ["a"] })).toEqual(["a", "chain3"]);
    expect(built({ features: ["weak"] })).toEqual(["chain3"]);
    expect(built({ features: ["b?/x"] })).toEqual(["chain3"]);
    expect(built({ features: ["weak,b"] })).toEqual(["b", "chain3"]);
    expect(built({ features: ["viadep"] })).toEqual(["chain3"]);
    expect(built({ features: ["deep"], noDefaultFeatures: true })).toEqual(["a", "full"]);
    expect(built({ features: ["p/full"] })).toEqual(["a", "chain3", "full"]);
    expect(built({ features: ["a?/x", "b"] })).toEqual(["b", "chain3"]);
    // A feature named after a dependency that is not optional stays off,
    // as cargo leaves it.
    expect(
      [...enabledFeatures("p", { a: [], full: ["a/x"] }, { features: ["full"] }, [])].sort(),
    ).toEqual(["full"]);
  });

  // @mara verifies REQ-BUILD-INPUT-CHECK
  it(
    "fails a cached build whose record in the folder of the triple that CARGO_BUILD_TARGET or build.target picks names an undeclared file",
    async () => {
      const host = hostTriple();
      await inFixture("undeclared-files", undefined, async (workspace) => {
        const byEnv = { CARGO_BUILD_TARGET: host };
        const graphByEnv = await workspace.graph(byEnv);
        expect(graphByEnv.projects.plain.targets?.build?.cache).toBe(true);
        const first = await nx(workspace, ["run", "plain:build"], byEnv);
        expectStatus(first, "nonzero");
        expect(listedFiles(first.output, "plain")).toEqual(["shared/plain.txt"]);
        expect(
          existsSync(join(workspace.root, "rust", "target", host, "debug", "libplain.d")),
        ).toBe(true);
        expect(existsSync(join(workspace.root, "rust", "target", "debug", "libplain.d"))).toBe(
          false,
        );

        applyFileChanges(workspace.root, {
          "rust/.cargo/config.toml": `[build]\ntarget = ${JSON.stringify(host)}\n`,
        });
        const graphByConfig = await workspace.graph();
        expect(graphByConfig.projects.plain.targets?.build?.cache).toBe(true);
        const second = await nx(workspace, ["run", "plain:build"]);
        expectStatus(second, "nonzero");
        expect(listedFiles(second.output, "plain")).toEqual(["shared/plain.txt"]);
      });
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-BUILD-INPUT-CHECK
  it(
    "fails nothing for a file generated in OUT_DIR, a path outside the repository and a vendored registry crate",
    async () => {
      const registry = LocalRegistry.create([
        {
          name: "greet",
          version: "0.1.0",
          source: 'pub fn greet() -> &\'static str {\n    "hello"\n}\n',
        },
      ]);
      try {
        await inFixture(
          "undeclared-files",
          {
            "rust/crates/reader/Cargo.toml": (manifest = "") =>
              crateTable(
                'fileInputs = ["../../../shared/proto.txt", "../../../shared/banner.txt", "../../../shared/assets/**"]',
              )(manifest.replace("[dependencies]\n", '[dependencies]\ngreet = "0.1"\n')),
            "rust/crates/reader/build.rs": (source = "") =>
              source.replace(
                'println!("cargo::rerun-if-changed=build.rs");',
                'println!("cargo::rerun-if-changed=build.rs");\n    println!("cargo::rerun-if-changed=../../../../outside.txt");',
              ),
            "rust/crates/reader/src/lib.rs": (source = "") =>
              `${source}\npub fn greeting() -> &'static str {\n    greet::greet()\n}\n`,
          },
          async (workspace) => {
            const outside = join(workspace.root, "..", "outside.txt");
            writeFileSync(outside, "outside\n");
            const env = { CARGO_HOME: registry.cargoHome };
            const tables = execFileSync("cargo", ["vendor", "--respect-source-config", "vendor"], {
              cwd: join(workspace.root, "rust"),
              env: testEnvironment(env),
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            });
            applyFileChanges(workspace.root, { "rust/.cargo/config.toml": tables });
            const { status, output } = await nx(workspace, ["run", "reader:build"], env);
            expect(output).not.toContain(failure);
            expectStatus({ status, output }, 0);
            const record = read(workspace, "rust/target/debug/libreader.d");
            expect(record).toContain("outside.txt");
            expect(record).toMatch(/\/out\/lines\.rs/);
            expect(record).not.toContain("vendor");
          },
        );
      } finally {
        registry.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

/** The tasks that Nx lists as failed at the end of a run, sorted. */
function failedTasks(output: string): string[] {
  const list = /Failed tasks:\n\n((?:- \S+\n?)+)/.exec(output)?.[1] ?? "";
  return [...list.matchAll(/^- (\S+)$/gm)].map((match) => match[1]).sort();
}

/** A new member `rust/crates/<name>` with a library, its dependencies and its own table. */
function newCrate(
  name: string,
  {
    dependencies = [],
    library,
    table = [],
  }: { dependencies?: string[]; library: string; table?: string[] },
): FileChanges {
  return {
    [`rust/crates/${name}/Cargo.toml`]: [
      "[package]",
      `name = "${name}"`,
      'version = "0.1.0"',
      'edition = "2024"',
      "",
      "[dependencies]",
      ...dependencies,
      ...(table.length === 0 ? [] : ["", "[package.metadata.nx]", ...table]),
      "",
    ].join("\n"),
    [`rust/crates/${name}/src/lib.rs`]: library,
  };
}

// In a batch, `nx run-many -t build`,
// without `--batch`, hands the batch executor the `build` tasks, which form
// one group that runs a single `cargo build --workspace`, and
// the check then runs for each task of the group with its own inputs.
describe("the check of a build's dependency files in a group of several crates", () => {
  const buildAll = workspaceArgs("build").join(" ");

  it(
    "fails the task of the crate that leaves out a file that a shared path dependency's build script reads, and passes the one that declares it",
    async () => {
      const files: FileChanges = {
        "rust/crates/schema/Cargo.toml":
          '[package]\nname = "schema"\nversion = "0.1.0"\nedition = "2024"\n',
        "rust/crates/schema/build.rs": [
          "fn main() {",
          '    let proto = "../../../shared/proto.txt";',
          '    println!("cargo::rerun-if-changed={proto}");',
          '    std::fs::read_to_string(proto).expect("the shared definition");',
          "}",
          "",
        ].join("\n"),
        "rust/crates/schema/src/lib.rs": "pub fn generated() -> u8 {\n    1\n}\n",
        ...newCrate("left", {
          dependencies: ['schema = { path = "../schema" }'],
          library: "pub fn left() -> u8 {\n    schema::generated()\n}\n",
          table: ['fileInputs = ["../../../shared/proto.txt"]'],
        }),
        ...newCrate("right", {
          dependencies: ['schema = { path = "../schema" }'],
          library: "pub fn right() -> u8 {\n    schema::generated()\n}\n",
        }),
      };
      await inFixture("undeclared-files", files, async (workspace) => {
        const { status, output } = await nx(workspace, [
          "run-many",
          "-t",
          "build",
          "-p",
          "left",
          "right",
        ]);
        expectStatus({ status, output }, "nonzero");
        expect(cargoCalls(workspace)).toEqual([buildAll]);
        expect(failedTasks(output)).toEqual(["right:build"]);
        expect(listedFiles(output, "right")).toEqual(["shared/proto.txt"]);
        expect(output).not.toContain(`left:build: ${failure}`);
        // The record of left names the file all the same.
        expect(read(workspace, "rust/target/debug/libleft.d")).toContain("shared/proto.txt");
      });
    },
    HARNESS_TIMEOUT,
  );
});
