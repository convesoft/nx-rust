import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { platformArchAbi } from "../src/graph/napi";
import {
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  pnpmLockfile,
  runNx,
  taskCalls,
  testEnvironment,
  workspaceArgs,
} from "./harness";

// Node addon builds with a
// real cargo, the real @napi-rs/cli of this repository's devDependencies and
// real Nx. In napi-addons, the rust/ workspace has the addons addon-a and
// addon-b, cdylib crates with a build script that calls napi_build::setup()
// and a package.json whose napi setting binaryName names the addon; addon-a
// re-exports core-napi, a library with a #[napi] function, on which the
// ordinary library consumer depends too; plain-cdylib is a cdylib without
// napi. The crates.io packages come from a local registry in the fixture, so
// that cargo needs no network.

/** The folder of the napi CLI that this repository installs. */
const napiCli = realpathSync(dirname(require.resolve("@napi-rs/cli/package.json")));

/** The host's triple, as `rustc -vV` names it. */
const host = /^host: (\S+)$/m.exec(
  execFileSync("rustc", ["-vV"], { env: testEnvironment(), encoding: "utf8" }),
)?.[1] as string;

/** The addon file of `binaryName` on the host. */
const addonFile = (binaryName: string) => `${binaryName}.${platformArchAbi(host)}.node`;

const addonA = "rust/crates/addon-a";
const addonB = "rust/crates/addon-b";

/** Copies the fixture and links the napi CLI into its node_modules. */
function create(...files: (FileChanges | undefined)[]): FixtureWorkspace {
  const workspace = FixtureWorkspace.create("napi-addons", ...files);
  linkCli(workspace);
  return workspace;
}

function linkCli(workspace: FixtureWorkspace, cli = napiCli): void {
  const folder = join(workspace.root, "node_modules", "@napi-rs");
  mkdirSync(folder, { recursive: true });
  symlinkSync(cli, join(folder, "cli"), "dir");
}

function read(workspace: FixtureWorkspace, path: string): string {
  return readFileSync(join(workspace.root, path), "utf8");
}

/** Runs Nx after forgetting the logged cargo calls. */
async function nx(workspace: FixtureWorkspace, args: string[], env: Record<string, string> = {}) {
  workspace.cargo.clear();
  return runNx(workspace, args, env);
}

/** What Node gets from calling `expression` on the addon loaded through the crate's index.js. */
function call(workspace: FixtureWorkspace, crate: string, expression: string): string {
  return execFileSync(
    process.execPath,
    [
      "-e",
      `const m = require(${JSON.stringify(join(workspace.root, crate, "index.js"))}); console.log(JSON.stringify(${expression}))`,
    ],
    { encoding: "utf8" },
  ).trim();
}

/** Fails with the output where Nx failed. */
function expectSuccess(run: { status: number | null; output: string }): void {
  expect({ status: run.status, output: run.status === 0 ? "" : run.output }).toEqual({
    status: 0,
    output: "",
  });
}

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;
const restored = (output: string, task: string) =>
  new RegExp(`nx run ${task}\\s+${hit}`).test(output);
/** Whether Nx ran `task` or restored it, as opposed to leaving it out. */
const ran = (output: string, task: string) => new RegExp(`nx run ${task}(\\s|$)`, "m").test(output);

/** The files in a folder of cargo's artifacts, such as `target/debug`, but its locks. */
function artifactFiles(folder: string): string[] {
  return existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((entry) => !entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
    : [];
}

describe("napi-build", () => {
  // @mara verifies REQ-ARTIFACT-CACHE
  it(
    "hashes the CLI's locked dependencies without invalidating ordinary builds",
    async () => {
      const version = JSON.parse(readFileSync(join(napiCli, "package.json"), "utf8")).version;
      const root = {
        name: "repo",
        devDependencies: {
          "@napi-rs/cli": version,
          "@convesoft/nx-rust": "0.0.1",
          "left-pad": "^1",
        },
      };
      const lockfile = (toolkit: string, unrelated: string) =>
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": root,
            "node_modules/@convesoft/nx-rust": { version: "0.0.1" },
            "node_modules/@napi-rs/cli": { version, dependencies: { "es-toolkit": "^1.53.1" } },
            "node_modules/es-toolkit": { version: toolkit },
            "node_modules/left-pad": { version: unrelated },
          },
        });
      const workspace = create({
        "package.json": JSON.stringify(root),
        "package-lock.json": lockfile("1.53.1", "1.2.0"),
      });
      try {
        const tasks = ["addon-a:napi-build", "addon-a:build"];
        const file = join(workspace.root, "package-lock.json");
        const before = await workspace.hashTasks(tasks);
        writeFileSync(file, lockfile("1.53.2", "1.2.0"));
        const after = await workspace.hashTasks(tasks);
        expect(after["addon-a:napi-build"].value).not.toBe(before["addon-a:napi-build"].value);
        expect(after["addon-a:build"].value).toBe(before["addon-a:build"].value);
        writeFileSync(file, lockfile("1.53.2", "1.3.0"));
        const unrelated = await workspace.hashTasks(tasks);
        expect(unrelated["addon-a:napi-build"].value).toBe(after["addon-a:napi-build"].value);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-ARTIFACT-CACHE
  it(
    "hashes the dependency versions of the crate's own CLI without an npm node",
    async () => {
      const modules = `${addonA}/node_modules`;
      const leaf = `${modules}/formatter/node_modules/parser/package.json`;
      const parser = (version: string) =>
        JSON.stringify({ name: "parser", version, peerDependencies: { formatter: "1" } });
      const workspace = create({
        "package.json": JSON.stringify({ name: "repo", devDependencies: { "left-pad": "1.3.0" } }),
        "node_modules/.modules.yaml": "{}\n",
        "pnpm-lock.yaml": pnpmLockfile(null).replace(
          "importers:",
          "overrides:\n  '@napi-rs/cli@3': 3.10.12\n\nimporters:",
        ),
        [`${modules}/@napi-rs/cli/package.json`]: JSON.stringify({
          name: "@napi-rs/cli",
          version: "3.10.12",
          dependencies: { formatter: "1" },
        }),
        [`${modules}/formatter/package.json`]: JSON.stringify({
          name: "formatter",
          version: "1.0.0",
          dependencies: { parser: "1" },
        }),
        [leaf]: parser("1.0.0"),
      });
      try {
        const tasks = ["addon-a:napi-build", "addon-b:napi-build"];
        const before = await workspace.hashTasks(tasks);
        writeFileSync(join(workspace.root, leaf), parser("1.0.1"));
        const after = await workspace.hashTasks(tasks);
        expect(after["addon-a:napi-build"].value).not.toBe(before["addon-a:napi-build"].value);
        expect(after["addon-b:napi-build"].value).toBe(before["addon-b:napi-build"].value);
        writeFileSync(join(workspace.root, leaf), parser("1.0.0"));
        const restored = await workspace.hashTasks(tasks);
        expect(restored["addon-a:napi-build"].value).toBe(before["addon-a:napi-build"].value);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-ARTIFACT-TARGETS
  // @mara verifies REQ-ARTIFACT-CACHE
  it(
    "exists on the addon crates only, unless artifacts says otherwise, with the addon's files as outputs and no inputs, and can be renamed",
    async () => {
      const workspace = create({
        "rust/crates/addon-b/Cargo.toml": (text) =>
          `${text}\n[package.metadata.nx]\nartifacts = []\n`,
        "rust/crates/plain-cdylib/Cargo.toml": (text) =>
          `${text}\n[package.metadata.nx]\nartifacts = ["napi"]\n`,
      });
      try {
        const { projects } = await workspace.graph();
        const withTarget = Object.keys(projects)
          .filter((name) => projects[name].targets?.["napi-build"] !== undefined)
          .sort();
        expect(withTarget).toEqual(["addon-a", "plain-cdylib"]);
        const target = projects["addon-a"].targets?.["napi-build"];
        expect(target).toMatchObject({
          executor: "@convesoft/nx-rust:cargo-outputs",
          cache: true,
          outputs: [
            `{projectRoot}/${addonFile("addon-a")}`,
            "{projectRoot}/index.js",
            "{projectRoot}/index.d.ts",
          ],
          dependsOn: [expect.objectContaining({ target: "lockfile" })],
        });
        expect(target?.configurations).toEqual({ "all-features": { allFeatures: true } });
        expect(target?.inputs).toEqual(
          expect.arrayContaining([
            { env: "npm_new_version" },
            { env: "RUSTFLAGS" },
            { runtime: expect.stringContaining("print-napi-cli.js") },
          ]),
        );
        expect(projects["addon-a"].namedInputs?.default).toEqual(
          expect.arrayContaining([
            `!{projectRoot}/${addonFile("addon-a")}`,
            "!{projectRoot}/index.js",
            "!{projectRoot}/index.d.ts",
          ]),
        );
        expect(projects["shared"].namedInputs?.default).not.toContain("!{projectRoot}/index.js");

        workspace.reset({
          "nx.json": (text) => {
            const config = JSON.parse(text ?? "{}");
            const [entry] = config.plugins;
            const plugin = typeof entry === "string" ? entry : entry.plugin;
            config.plugins = [{ plugin, options: { targetNames: { "napi-build": "addon" } } }];
            return JSON.stringify(config);
          },
        });
        const renamed = (await workspace.graph()).projects;
        expect(renamed["addon-a"].targets?.addon?.metadata?.cargo.target).toBe("napi-build");
        expect(renamed["addon-a"].targets?.["napi-build"]).toBeUndefined();
        expect(renamed["shared"].targets?.addon).toBeUndefined();
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies REQ-ARTIFACT-TARGETS
  // @mara verifies REQ-ARTIFACT-CACHE
  it(
    "builds two addons in one batch, one cargo build for both, into the files that napi build --platform writes, which Node loads and Nx restores",
    async () => {
      const workspace = create();
      const reference = create();
      try {
        const run = await nx(workspace, ["run-many", "-t", "napi-build"]);
        expectSuccess(run);
        expect(
          taskCalls(workspace)
            .filter((c) => c.args[0] === "build")
            .map((c) => c.args),
        ).toEqual([workspaceArgs("build")]);
        // The compile built in a stage and moved nothing into the artifact
        // directory, where the copy started without its crates' files.
        expect(artifactFiles(join(workspace.root, "rust", "target", "debug"))).toEqual([]);
        expect(existsSync(join(workspace.root, "rust", "target", ".nx-rust-stage"))).toBe(true);
        expect(readdirSync(join(workspace.root, "rust", "target", ".nx-rust-stage"))).toEqual([]);
        for (const [crate, name] of [
          [addonA, "addon-a"],
          [addonB, "addon-b"],
        ]) {
          expect(existsSync(join(workspace.root, crate, addonFile(name)))).toBe(true);
        }
        // napi build of the CLI itself on addon-a (which also re-exports core-napi),
        // in a copy of its own.
        const cli = spawnSync(
          process.execPath,
          [join(napiCli, "dist", "cli.js"), "build", "--platform"],
          { cwd: join(reference.root, addonA), env: testEnvironment(), encoding: "utf8" },
        );
        expect({ status: cli.status, stderr: cli.status === 0 ? "" : cli.stderr }).toEqual({
          status: 0,
          stderr: "",
        });
        for (const file of ["index.js", "index.d.ts"]) {
          expect({ crate: addonA, file, text: read(workspace, `${addonA}/${file}`) }).toEqual({
            crate: addonA,
            file,
            text: read(reference, `${addonA}/${file}`),
          });
          expect(existsSync(join(workspace.root, addonB, file))).toBe(true);
        }
        // The dependency's items, and not the other addon's.
        expect(read(workspace, `${addonA}/index.d.ts`)).toContain("coreFn");
        expect(read(workspace, `${addonA}/index.d.ts`)).not.toContain("sumB");
        expect(read(workspace, `${addonB}/index.d.ts`)).not.toContain("coreFn");
        expect(call(workspace, addonA, "[m.sumA(2, 1), m.coreFn(1)]")).toBe("[5,2]");
        expect(call(workspace, addonB, "m.sumB(3, 1)")).toBe("7");

        // A file changed by hand changes no key and comes back from the cache.
        const before = await workspace.hashTasks(["addon-a:napi-build"]);
        writeFileSync(join(workspace.root, addonA, "index.d.ts"), "changed\n");
        const after = await workspace.hashTasks(["addon-a:napi-build"]);
        expect(after["addon-a:napi-build"].value).toBe(before["addon-a:napi-build"].value);
        const again = await nx(workspace, ["run-many", "-t", "napi-build"]);
        expectSuccess(again);
        expect(restored(again.output, "addon-a:napi-build")).toBe(true);
        expect(read(workspace, `${addonA}/index.d.ts`)).toContain("coreFn");
        expect(taskCalls(workspace).filter((c) => c.args[0] === "build")).toEqual([]);
      } finally {
        workspace.remove();
        reference.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );

  it(
    "keys on the header file of the type definitions and refuses one outside the repository",
    async () => {
      const header = (file: string): FileChanges => ({
        "rust/crates/addon-a/package.json": (text) => {
          const json = JSON.parse(text ?? "{}");
          json.napi.dtsHeaderFile = file;
          return JSON.stringify(json, null, 2);
        },
      });
      const workspace = create(header("../../../types/header.d.ts"), {
        "types/header.d.ts": "// first header\n",
      });
      try {
        const { projects } = await workspace.graph();
        expect(projects["addon-a"].targets?.["napi-build"].inputs).toContainEqual({
          fileset: "{workspaceRoot}/types/header.d.ts",
          includeIgnored: true,
        });
        const first = await workspace.hashTasks(["addon-a:napi-build"]);
        writeFileSync(join(workspace.root, "types/header.d.ts"), "// second header\n");
        const second = await workspace.hashTasks(["addon-a:napi-build"]);
        expect(second["addon-a:napi-build"].value).not.toBe(first["addon-a:napi-build"].value);
        const run = await nx(workspace, ["run", "addon-a:napi-build"]);
        expectSuccess(run);
        expect(read(workspace, `${addonA}/index.d.ts`)).toMatch(/^\/\/ second header/);

        workspace.reset(header("../../../../outside.d.ts"));
        linkCli(workspace);
        const outside = await nx(workspace, ["run", "addon-a:napi-build"]);
        expectStatus(outside, "nonzero");
        expect(outside.output).toContain(
          `addon-a:napi-build: the napi settings in the package.json of addon-a name the dtsHeaderFile ${join(workspace.root, "..", "outside.d.ts")}, which lies outside the repository`,
        );
        expect(taskCalls(workspace).filter((c) => c.args[0] === "build")).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "fails where a library's build script does not call napi_build::setup(), naming the library",
    async () => {
      const workspace = create({
        "rust/crates/helper/Cargo.toml":
          '[package]\nname = "helper"\nversion = "0.1.0"\nedition.workspace = true\nrust-version.workspace = true\n\n[dependencies]\nnapi.workspace = true\nnapi-derive.workspace = true\n\n[build-dependencies]\nnapi-build.workspace = true\n',
        "rust/crates/helper/build.rs": "fn main() {}\n",
        "rust/crates/helper/src/lib.rs":
          "use napi_derive::napi;\n\n#[napi]\npub fn helper_fn() -> i32 {\n    3\n}\n",
        "rust/crates/addon-b/Cargo.toml": (text) =>
          `${text}`.replace(
            'shared = { path = "../shared" }',
            'shared = { path = "../shared" }\nhelper = { path = "../helper" }',
          ),
        "rust/crates/addon-b/src/lib.rs": (text) => `${text}\npub use helper::*;\n`,
      });
      try {
        // The first compile builds the helper, which writes its file once.
        const first = await nx(workspace, ["run", "addon-b:napi-build", "--skip-nx-cache"]);
        expectSuccess(first);
        expect(read(workspace, `${addonB}/index.d.ts`)).toContain("helperFn");
        // Forcing does not reach it after that.
        const second = await nx(workspace, ["run", "addon-b:napi-build", "--skip-nx-cache"]);
        expectStatus(second, "nonzero");
        expect(second.output).toContain(
          "addon-b:napi-build: helper, which the addon is or depends on, uses napi-derive but wrote no type information",
        );
        expect(second.output).toContain("does not run napi_build::setup()");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "fails both addons before cargo where they have one [lib] name",
    async () => {
      const workspace = create({
        "rust/crates/addon-b/Cargo.toml": (text) =>
          `${text}`.replace('crate-type = ["cdylib"]', 'name = "addon_a"\ncrate-type = ["cdylib"]'),
      });
      try {
        const run = await nx(workspace, ["run-many", "-t", "napi-build"]);
        expectStatus(run, "nonzero");
        for (const [task, other] of [
          ["addon-a:napi-build", "addon-b"],
          ["addon-b:napi-build", "addon-a"],
        ]) {
          expect(run.output).toContain(`${task}: the library of`);
          expect(run.output).toMatch(
            new RegExp(`${task}: [^\\n]*libaddon_a\\.so, which ${other} in`),
          );
        }
        expect(
          taskCalls(workspace).filter((c) => c.args[0] === "build" || c.args[0] === "tree"),
        ).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies ADR-NAPI-SHARED-BUILD-DIR
  it(
    "leaves plain cargo to compile again only the napi crates and what depends on them",
    async () => {
      const workspace = create();
      try {
        const rust = join(workspace.root, "rust");
        const env = testEnvironment();
        execFileSync("cargo", ["build", "--workspace"], { cwd: rust, env, stdio: "ignore" });
        expectSuccess(await nx(workspace, ["run-many", "-t", "napi-build"]));
        const json = execFileSync("cargo", ["build", "--workspace", "--message-format=json"], {
          cwd: rust,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        const compiled = json
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line))
          .filter((message) => message.reason === "compiler-artifact" && message.fresh === false)
          .map((message) => message.target.name as string)
          .sort();
        expect([...new Set(compiled)]).toEqual(["addon_a", "addon_b", "consumer", "core_napi"]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );

  // @mara verifies ADR-NAPI-RS-3
  it(
    "fails before cargo without a supported @napi-rs/cli, for napi-derive 2 and for another triple",
    async () => {
      const workspace = FixtureWorkspace.create("napi-addons");
      try {
        const missing = await nx(workspace, ["run", "addon-a:napi-build"]);
        expectStatus(missing, "nonzero");
        expect(missing.output).toContain(
          "addon-a:napi-build: The napi CLI is not installed, but the napi-build target of the crate addon-a needs it.",
        );
        // A CLI of an older release.
        const old = join(workspace.root, "..", "old-cli");
        mkdirSync(old, { recursive: true });
        writeFileSync(
          join(old, "package.json"),
          JSON.stringify({ name: "@napi-rs/cli", version: "3.3.0", main: "index.js" }),
        );
        linkCli(workspace, old);
        const older = await nx(workspace, ["run", "addon-a:napi-build"]);
        expectStatus(older, "nonzero");
        expect(older.output).toContain(
          "addon-a:napi-build: the installed @napi-rs/cli is 3.3.0, but",
        );
        expect(taskCalls(workspace).filter((c) => c.args[0] === "build")).toEqual([]);

        workspace.reset({
          "third_party/napi-derive/Cargo.toml":
            '[package]\nname = "napi-derive"\nversion = "2.16.13"\nedition = "2021"\n\n[lib]\nproc-macro = true\n\n[workspace]\n',
          "third_party/napi-derive/src/lib.rs": "",
          "rust/crates/old-addon/Cargo.toml":
            '[package]\nname = "old-addon"\nversion = "0.1.0"\nedition.workspace = true\nrust-version.workspace = true\n\n[lib]\ncrate-type = ["cdylib"]\n\n[dependencies]\nnapi.workspace = true\nnapi-derive = { path = "../../../third_party/napi-derive" }\n',
          "rust/crates/old-addon/package.json": JSON.stringify({
            name: "old-addon",
            version: "0.1.0",
          }),
          "rust/crates/old-addon/src/lib.rs": "",
        });
        linkCli(workspace);
        const derive = await nx(workspace, ["run", "old-addon:napi-build"]);
        expectStatus(derive, "nonzero");
        expect(derive.output).toContain(
          "old-addon:napi-build: old-addon depends on napi-derive 2.16.13, but napi-build builds Node addons of napi-rs 3",
        );

        const triple = await nx(workspace, ["run", "addon-a:napi-build"], {
          CARGO_BUILD_TARGET: "wasm32-unknown-unknown",
        });
        expectStatus(triple, "nonzero");
        expect(triple.output).toContain(
          `addon-a:napi-build: napi-build builds Node addons for the host, ${host}, only`,
        );
        expect(taskCalls(workspace).filter((c) => c.args[0] === "build")).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 2,
  );
});

describe("JS projects that consume the addon", () => {
  /**
   * addon-a enrolled as the package @napi/addon-a, and two projects whose
   * build depends on its napi-build: web, with the artifact's files as an
   * input, and web-plain, without them.
   */
  const consumers: FileChanges = {
    "package.json": JSON.stringify({ name: "napi-root", private: true }),
    "pnpm-workspace.yaml": "packages:\n  - rust/crates/addon-a\n  - apps/*\n",
    ...Object.fromEntries(
      (
        [
          ["web", true],
          ["web-plain", false],
        ] as const
      ).flatMap(([name, input]) => [
        [`apps/${name}/index.js`, "module.exports = 1;\n"],
        [
          `apps/${name}/package.json`,
          JSON.stringify({
            name,
            private: true,
            dependencies: { "@napi/addon-a": "workspace:*" },
            nx: {
              targets: {
                build: {
                  command: `echo ${name}`,
                  cache: true,
                  dependsOn: [{ projects: ["@napi/addon-a"], target: "napi-build" }],
                  inputs: [
                    "default",
                    "^default",
                    ...(input ? [{ dependentTasksOutputFiles: "**/*" }] : []),
                  ],
                },
              },
            },
          }),
        ],
      ]),
    ),
  };

  it(
    "are restored after a change of RUSTFLAGS alone only without the artifact's files as an input",
    async () => {
      const workspace = create(consumers);
      try {
        const graph = await workspace.graph();
        for (const source of ["web", "web-plain"]) {
          expect(graph.dependencies).toContainEqual(
            expect.objectContaining({ source, target: "@napi/addon-a" }),
          );
        }
        const builds = ["run-many", "-t", "build", "-p", "web", "web-plain"];
        const first = await nx(workspace, builds);
        expectSuccess(first);
        // Both consumers run; Nx leaves out a requested project without the target.
        for (const task of ["web:build", "web-plain:build"]) {
          expect({ task, ran: ran(first.output, task) }).toEqual({ task, ran: true });
        }
        expect(first.output).toMatch(/nx run @napi\/addon-a:napi-build/);
        const flags = await nx(workspace, builds, { RUSTFLAGS: "-C debuginfo=0" });
        expectSuccess(flags);
        for (const task of ["web:build", "web-plain:build"]) {
          expect({ task, ran: ran(flags.output, task) }).toEqual({ task, ran: true });
        }
        expect(restored(flags.output, "@napi/addon-a:napi-build")).toBe(false);
        // With the artifact's files as an input: a miss.
        expect(restored(flags.output, "web:build")).toBe(false);
        // Without them: a hit.
        expect(restored(flags.output, "web-plain:build")).toBe(true);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );
});
