#!/usr/bin/env node
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");

const root = resolve(__dirname, "../../..");
process.chdir(root);
require("@swc-node/register");
const { FixtureWorkspace, withoutColours } = require("../../../nx-rust/test/harness/workspace.ts");
const { testEnvironment } = require("../../../nx-rust/test/harness/environment.ts");
const { taskCalls } = require("../../../nx-rust/test/harness/task-runs.ts");

const plugin = join(root, "dist/nx-rust");
const fixture = "subfolder-workspace";
const projects = ["api", "codegen", "model", "rust", "testkit"];
const features = { graph, cache, batch, test };
const read = (file) => readFileSync(file, "utf8");
const command = (bin, ...args) =>
  execFileSync(bin, args, { env: testEnvironment(), encoding: "utf8" }).trim();

function doctor() {
  const nx = require("nx/package.json");
  assert.equal(nx.version, require("../../../package.json").devDependencies.nx);
  accessSync(join(dirname(require.resolve("nx/package.json")), nx.bin.nx));
  const pkg = JSON.parse(read(join(plugin, "package.json")));
  assert.equal(pkg.name, "@convesoft/nx-rust");
  const built = statSync(join(plugin, pkg.main)).mtimeMs;
  accessSync(join(plugin, pkg.executors));
  const inputs = readdirSync("nx-rust/src", { recursive: true }).map((name) => join("src", name));
  for (const name of [
    ...inputs,
    "package.json",
    "executors.json",
    "tsconfig.lib.json",
    "project.json",
  ]) {
    assert(
      statSync(join("nx-rust", name)).mtimeMs <= built,
      `Newer input ${name}. Rebuild with pnpm nx build nx-rust --skip-nx-cache`,
    );
  }
  accessSync(join("nx-rust/test/fixtures", fixture, "rust/Cargo.toml"));
  const cargo = command("cargo", "--version");
  assert.match(cargo, /^cargo 1\.(9[1-9]|\d{3,})\./);
  if (process.platform === "linux") {
    assert.match(command("script", "--version"), /util-linux/);
    command("timeout", "--version");
  } else {
    assert.equal(process.platform, "darwin");
    accessSync("/usr/bin/script", constants.X_OK);
  }
  return {
    root,
    revision: command("git", "rev-parse", "HEAD"),
    plugin,
    built: new Date(built).toISOString(),
    node: process.version,
    nx: nx.version,
    cargo,
    rustc: command("rustc", "--version"),
    fixture,
  };
}

function scratch() {
  let parent = process.env.TMPDIR;
  function usable(dir) {
    if (!dir) return false;
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
      const type =
        process.platform === "linux"
          ? command("findmnt", "-no", "FSTYPE", "-T", dir)
          : command("stat", "-f", "%T", dir);
      return statSync(dir).isDirectory() && type && !/tmpfs|ramfs/.test(type);
    } catch {
      return false;
    }
  }
  if (!usable(parent)) {
    parent = join(homedir(), ".tmp");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    assert(
      usable(parent) && !(statSync(parent).mode & 0o077),
      "Need writable disk-backed TMPDIR or private ~/.tmp",
    );
  }
  return command("mktemp", "-d", join(realpathSync(parent), "agent.XXXXXXXX"));
}

// Each command gets its own PTY. script merges stdout and stderr.
async function drive(workspace, evidence, feature) {
  function record(data) {
    writeFileSync(join(evidence, "steps.jsonl"), JSON.stringify({ feature, ...data }) + "\n", {
      flag: "a",
    });
  }
  const env = {
    CARGO_NET_OFFLINE: "true",
    CARGO_HOME: join(process.env.TMPDIR, "cargo-home"),
    NX_NO_CLOUD: "true",
    NX_TUI: "false",
    NX_SOCKET_DIR: join(process.env.TMPDIR, "sockets"),
  };
  async function nx(args, expected = 0) {
    workspace.cargo.clear();
    console.log("$ nx", ...args);
    let result;
    if (process.platform === "linux") {
      result = await workspace.nxInTerminal(args, env, 120, { columns: 160, rows: 40 });
    } else {
      const cli = join(workspace.root, "node_modules/nx", require("nx/package.json").bin.nx);
      const run = spawnSync(
        "/usr/bin/script",
        ["-q", "/dev/null", process.execPath, cli, ...args],
        {
          cwd: workspace.root,
          encoding: "utf8",
          timeout: 120000,
          env: workspace.cargo.environment(
            testEnvironment({ ...env, NX_ISOLATE_PLUGINS: "false" }),
          ),
        },
      );
      result = { status: run.status, output: run.stdout + run.stderr };
    }
    const output = withoutColours(result.output).replaceAll("\r", "");
    const calls = taskCalls(workspace).map(({ args }) => args[0]);
    record({
      argv: ["nx", ...args],
      status: result.status,
      expected,
      output,
      cargo: workspace.cargoCalls(),
    });
    assert.equal(result.status, expected, output);
    return { output, calls };
  }
  await features[feature]({ nx, record, evidence, path: (name) => join(workspace.root, name) });
  console.log("PASS", feature);
}

// @mara verifies REQ-INFERRED-PROJECTS
// @mara verifies REQ-DEPENDENCY-EDGES
async function graph({ nx, evidence }) {
  const { output } = await nx(["show", "projects", "--json"]);
  assert.deepEqual(JSON.parse(output).sort(), projects);
  const file = join(evidence, "graph.json");
  await nx(["graph", "--file=" + file]);
  const { nodes, dependencies } = JSON.parse(read(file)).graph;
  assert.equal(nodes.api.data.root, "rust/crates/api");
  const targets = (name) => dependencies[name].map((edge) => edge.target).sort();
  assert.deepEqual(targets("api"), ["codegen", "model", "testkit"]);
  assert.deepEqual(
    targets("rust"),
    projects.filter((name) => name !== "rust"),
  );
}

// @mara verifies REQ-CACHE-OUTPUTS
// @mara verifies REQ-INPUT-FILES
async function cache({ nx, record, path }) {
  const binary = path("rust/target/debug/api");
  const depInfo = binary + ".d";
  async function build(phase, expected, model) {
    const { calls } = await nx(["run", "api:build", "--output-style=static"]);
    assert(existsSync(binary), `Missing executable after ${phase}`);
    const run = spawnSync(binary, [], {
      cwd: path("."),
      env: testEnvironment(),
      encoding: "utf8",
      timeout: 10000,
    });
    const sha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
    record({
      phase,
      argv: ["./rust/target/debug/api"],
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      sha256,
      depInfo: existsSync(depInfo),
    });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    assert.deepEqual(calls, expected);
    assert.equal(run.stdout.trim(), model + " model, generated by codegen");
    return sha256;
  }
  const cold = await build("cold", ["build"], "model");
  rmSync(binary);
  rmSync(depInfo);
  record({ deleted: ["api", "api.d"] });
  assert.equal(await build("restore", [], "model"), cold);
  assert(!existsSync(depInfo), "Nx restored Cargo's dependency record");
  const file = "rust/crates/model/src/lib.rs";
  const before = read(path(file));
  const after = before.replace('"model"', '"updated"');
  assert.notEqual(before, after);
  writeFileSync(path(file), after);
  record({ file, before, after });
  assert.notEqual(await build("changed", ["build"], "updated"), cold);
}

// @mara verifies REQ-BATCHING
async function batch({ nx }) {
  const args = ["run-many", "-t", "check", "-p", "api", "model", "--output-style=static"];
  const first = await nx(args);
  assert.deepEqual(first.calls, ["check"]);
  for (const crate of ["api", "model"])
    assert(first.output.includes(crate + ":check"), first.output);
  const second = await nx(args);
  assert.deepEqual(second.calls, []);
  for (const crate of ["api", "model"])
    assert.match(
      second.output,
      new RegExp(crate + ":check\\s+\\[(local cache|existing outputs match the cache)"),
    );
  assert.deepEqual((await nx([...args, "--skip-nx-cache", "--batch=false"])).calls, [
    "check",
    "check",
  ]);
}

// @mara verifies REQ-TEST-RUNNER
async function test({ nx, record, path }) {
  const file = "rust/crates/api/src/lib.rs";
  const good = read(path(file));
  const bad = good.replace('"testkit"', '"deliberate-mismatch"');
  assert.notEqual(good, bad);
  const args = ["run", "api:test", "--output-style=static"];
  for (const [source, expected] of [
    [bad, 1],
    [good, 0],
  ]) {
    writeFileSync(path(file), source);
    record({ file, source: read(path(file)) });
    const { output, calls } = await nx(args, expected);
    assert(calls.includes("test"), output);
    assert.match(output, expected ? /uses_the_test_kit .*FAILED/ : /uses_the_test_kit .*ok/);
    if (expected) assert.match(output, /deliberate-mismatch/);
  }
}

async function main() {
  const [feature, ...extra] = process.argv.slice(2);
  assert(
    !extra.length && ["doctor", "all", ...Object.keys(features)].includes(feature),
    "Usage: verify.cjs doctor|all|graph|cache|batch|test",
  );
  const info = doctor();
  console.log(info);
  if (feature === "doctor") return;
  const evidence = scratch();
  console.log("Evidence", evidence);
  const work = join(evidence, "work");
  mkdirSync(work);
  process.env.TMPDIR = work;
  process.env.NX_RUST_TEST_COMPILED_PLUGIN = plugin;
  delete process.env.NX_RUST_KEEP_FIXTURES;
  delete process.env.NX_RUST_TEST_RUN_SOCKETS;
  delete process.env.NX_RUST_TEST_RUN_FOLDER;
  const report = { ...info, feature, passed: [], result: "FAIL" };
  try {
    for (const name of feature === "all" ? Object.keys(features) : [feature]) {
      const workspace = FixtureWorkspace.create(fixture, {
        "nx.json": JSON.stringify({ analytics: false, plugins: ["@convesoft/nx-rust"] }),
        "rust/crates/api/src/main.rs": 'fn main() { println!("{}", api::describe()); }\n',
      });
      try {
        await drive(workspace, evidence, name);
        report.passed.push(name);
      } finally {
        workspace.remove();
      }
    }
    report.result = "PASS";
  } catch (error) {
    report.error = error.stack;
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
    writeFileSync(join(evidence, "report.json"), JSON.stringify(report, null, 2) + "\n");
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
