import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type FileChanges,
  FixtureWorkspace,
  installedToolchains,
  pinnedToolchain,
  runLockfileTasks,
  testEnvironment,
} from "./harness";

// Looks for wrong cache hits. Random walks edit a repository, one edit from
// the table below at a time, and Nx's own hasher gives the key of every task
// in every state. Two states that share a task's key would share its cached
// result, so real cargo, called directly and from an empty target folder,
// must give the task the same result in both. A changed key with the same
// result is fine. Nothing here reads the inputs that the plugin declares.
//
// Each walk starts from a random combination of settings and then changes every
// setting once, in a random order. It changes one at a time, because a second
// change that does reach the key would hide the first. States are compared with
// those of every walk, not only with the state before the edit. Cargo runs only
// for keys that several states share.
//
// NX_RUST_CACHE_HITS_SEED reruns one walk. NX_RUST_CACHE_HITS_WALKS runs that
// many walks, one seed after another, for a longer search. A failure prints the
// seed, the edits and the variables that replay it.
// The toolchain edit takes another installed toolchain, which needs Clippy and
// rustfmt. A replay needs the same toolchains as the failing run.
//
// Left out, because the contracts accept a stale result or do not cover them:
// - files outside a crate that a build script, macro or test reads without a
//   declaration, and files behind a link that only a wildcard matches
//   (REQ-BUILD-SCRIPT-INPUTS, ADR-DECLARED-INPUTS, RISK-UNDECLARED-INPUTS)
// - files that Nx ignores, and Cargo, Clippy and rustfmt settings above the
//   repository or in the user's folders (REQ-INPUT-FILES, RISK-HOST-ENVIRONMENT)
// - variables that nothing declares (REQ-ENV-ALLOWLIST)

// With both walks, each setting has an edit after which cargo gave some task
// another result, measured by running cargo in every state.
const defaultSeeds = [20270237, 20270310];

/** mulberry32, as in dotenv-equivalence.spec.ts. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const timeout = 3_600_000;

// The edits: every setting with its values, the first of which is the
// repository's plain state. An edit gives one setting another value.
const table = {
  // Sources: the crate, its dependencies of every kind, path crates of another
  // workspace and without a project (nxr-08gwaj, nxr-vaywmh).
  serverSource: ["a", "b", "broken"],
  serverReadme: ["a", "b"],
  serverTest: ["absent", "passes", "fails"],
  utilSource: ["a", "b", "unformatted"],
  codegenSource: ["a", "b"],
  testkitSource: ["a", "b"],
  modelSource: ["a", "b", "broken"],
  parserSource: ["a", "b"],
  lexerSource: ["a", "b"],
  // Manifests.
  workspaceVersion: ["0.1.0", "0.2.0"],
  sharedVersion: ["0.1.0", "0.2.0"],
  loudUtil: ["nobody", "cli", "extra member"],
  lexerFeature: ["off", "on"],
  lints: ["none", "warn"],
  profile: ["none", "debug"],
  // Redirected and locked packages (nxr-p5ybc0).
  redirection: ["none", "manifest patch", "config patch", "config paths"],
  forkSource: ["a", "b"],
  lockedTiny: ["0.1.1", "0.1.0"],
  // Declared files, plain, matched by a wildcard and behind links (nxr-1by7h4).
  proto: ["one", "two", "extra file"],
  bannerLink: ["a", "b", "through another link"],
  bannerText: ["a", "b"],
  assetsLink: ["one", "two"],
  assetsText: ["a", "b"],
  // Cargo's configuration files.
  backendConfig: ["none", "rustflags", "env", "include"],
  includedConfig: ["env", "rustflags"],
  rootConfig: ["none", "rustflags", "env", "legacy env", "link"],
  linkedConfig: ["a", "b"], // nxr-j675ja
  // Clippy's and rustfmt's (nxr-rpcfg4, nxr-wdj7bz).
  clippyConfig: ["none", "workspace", "hidden file", "crate", "link to strict", "link to lax"],
  clippyThreshold: ["2", "3"],
  rustfmtConfig: ["none", "workspace", "hidden file", "crate", "link to narrow", "link to wide"],
  rustfmtWidth: ["60", "80"],
  // The toolchain, from a file or RUSTUP_TOOLCHAIN.
  toolchainFile: ["none", "rust-toolchain.toml", "rust-toolchain"],
  toolchainVariable: ["unset", "set"],
  // The environment, from the command and the root's .env.
  rustflags: ["unset", "shrill"],
  profileVariable: ["unset", "opt-level"],
  greeting: ["unset", "a", "b"],
  dotenv: ["none", "greeting", "rustflags"],
  clippyConfDir: ["unset", "strict", "lax", "from Cargo's env"],
} as const satisfies Record<string, readonly string[]>;

type Setting = keyof typeof table;
type Settings = { [S in Setting]: (typeof table)[S][number] };
const settingNames = Object.keys(table) as Setting[];

interface Edit {
  setting: Setting;
  value: string;
}

function walkOf(seed: number): { start: Settings; edits: Edit[] } {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const settings: Record<string, string> = {};
  for (const setting of settingNames) {
    const [plain, ...others] = table[setting] as readonly string[];
    // Broken code hides what other edits change, so no walk starts with it.
    const working = others.filter((value) => value !== "broken");
    settings[setting] = next() < 0.5 ? pick(working) : plain;
  }
  const start = { ...settings } as Settings;
  const edits: Edit[] = [];
  const edit = (setting: Setting) => {
    const others = (table[setting] as readonly string[]).filter(
      (value) => value !== settings[setting],
    );
    settings[setting] = pick(others);
    edits.push({ setting, value: settings[setting] });
    // The next edit repairs broken code, which would hide what later edits change.
    if (settings[setting] === "broken") edit(setting);
  };
  // Every setting changes once per walk, in a random order.
  const left = [...settingNames];
  while (left.length > 0) {
    edit(left.splice(Math.floor(next() * left.length), 1)[0]);
  }
  return { start, edits };
}

const manifest = (name: string, rest = "", version = 'version = "0.1.0"') =>
  `[package]\nname = "${name}"\n${version}\nedition = "2024"\n${rest}`;
const text = (value: string) => `pub fn text() -> String {\n    ${value}\n}\n`;
const literal = (value: string) => text(`"${value}".to_string()`);
const noisy = '[build]\nrustflags = ["--cfg", "noisy"]\n';
const configured = (value: string) => `[env]\nCONFIGURED = "${value}"\n`;

/** The toolchain that the toolchain edits select: the pinned one where it is installed. */
function anotherToolchain(): string {
  const installed = installedToolchains();
  const others = installed.filter(({ isDefault }) => !isDefault).map(({ name }) => name);
  return (
    others.find((name) => name.startsWith(`${pinnedToolchain}-`)) ??
    others[0] ??
    installed[0]?.name ??
    "stable"
  );
}

type Files = Record<string, string | { link: string }>;

interface State {
  files: Files;
  env: Record<string, string>;
}

/** The files and the environment that the settings stand for, without the lockfiles. */
function render(settings: Settings, root: string, toolchain: string): State {
  const s = settings;
  const files: Files = {
    // The workspace "backend", whose crates have the tasks under test.
    "backend/Cargo.toml": [
      '[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n',
      `[workspace.package]\nversion = "${s.workspaceVersion}"\n`,
      `[workspace.lints.clippy]\n${s.lints === "warn" ? 'needless_return = "deny"\n' : 'needless_return = "allow"\n'}`,
      '[workspace.metadata.nx]\nfileInputs = ["../proto/**/*.proto"]\nenvInputs = ["GREETING"]\n',
      ...(s.profile === "debug" ? ["[profile.dev]\ndebug = 0\n"] : []),
      ...(s.redirection === "manifest patch"
        ? ['[patch.crates-io]\ntiny = { path = "../third_party/tiny" }\n']
        : []),
    ].join("\n"),
    "backend/crates/server/Cargo.toml": manifest(
      "server",
      `
[lints]
workspace = true

[package.metadata.nx]
fileInputs = ["../../../docs/banner.txt", "../../../assets/current/**"]

[dependencies]
model = { path = "../../../shared/crates/model" }
parser = { path = "../../../vendor/parser" }
tiny = "0.1"
util = { path = "../util" }

[build-dependencies]
codegen = { path = "../codegen" }

[dev-dependencies]
testkit = { path = "../testkit" }
`,
      "version.workspace = true",
    ),
    "backend/crates/server/build.rs": `use std::{env, fs, path::Path};

fn main() {
    let mut messages = 0;
    println!("cargo::rerun-if-changed=../../../proto");
    for entry in fs::read_dir("../../../proto").unwrap() {
        let text = fs::read_to_string(entry.unwrap().path()).unwrap();
        messages += text.matches("message ").count();
    }
    let out = Path::new(&env::var("OUT_DIR").unwrap()).join("generated.rs");
    let text = format!("{messages} messages by {}", codegen::text());
    fs::write(out, format!("pub const GENERATED: &str = {text:?};\\n")).unwrap();
}
`,
    "backend/crates/server/README.md": `readme ${s.serverReadme}\n`,
    "backend/crates/server/src/lib.rs": `#![allow(unexpected_cfgs)]

include!(concat!(env!("OUT_DIR"), "/generated.rs"));

#[cfg(noisy)]
fn only_when_noisy() {}

#[cfg(shrill)]
fn only_when_shrill() {}

pub fn three(a: u8, b: u8, c: u8) -> u8 {
    return a.wrapping_add(b).wrapping_add(c);
}

pub fn ten(a: u8, _: u8, _: u8, _: u8, _: u8, _: u8, _: u8, _: u8, _: u8, _: u8) -> u8 {
    a
}

// 70 and 105 columns wide, for rustfmt.
pub fn wide(_first_parameter_____: u8, _second_parameter_____: u8) {}
pub fn wider(_first_parameter______________________: u8, _second_parameter________________________: u8) {}

pub fn text() -> String {
    [
        ${s.serverSource === "broken" ? "missing" : `"server ${s.serverSource}"`},
        GENERATED,
        env!("CARGO_PKG_VERSION"),
        include_str!("../README.md"),
        include_str!("../../../../docs/banner.txt"),
        include_str!("../../../../assets/current/logo.txt"),
        option_env!("CONFIGURED").unwrap_or("not configured"),
        option_env!("GREETING").unwrap_or("no greeting"),
        &model::text(),
        &parser::text(),
        &tiny::text(),
        &util::text(),
    ]
    .join("|")
}

#[cfg(test)]
mod tests {
    #[test]
    fn prints() {
        println!("{} {}", super::text(), testkit::text());
        println!("{:?}", std::env::var("CONFIGURED"));
        println!("{:?}", std::env::var("GREETING"));
    }
}
`,
    "backend/crates/cli/Cargo.toml": manifest(
      "cli",
      `\n[dependencies]\nserver = { path = "../server" }\nutil = { path = "../util"${s.loudUtil === "cli" ? ', features = ["loud"]' : ""} }\n`,
    ),
    "backend/crates/cli/src/main.rs":
      'fn main() {\n    println!("{} {}", server::text(), util::text());\n}\n',
    "backend/crates/util/Cargo.toml": manifest("util", "\n[features]\nloud = []\n"),
    "backend/crates/util/src/lib.rs": `#![allow(unexpected_cfgs)]

#[cfg(noisy)]
fn only_when_noisy() {}

#[cfg(shrill)]
fn only_when_shrill() {}

pub fn text() -> String {
    ${s.utilSource === "unformatted" ? "  " : ""}format!("util ${s.utilSource === "b" ? "b" : "a"} {}", cfg!(feature = "loud"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn prints() {
        println!("{}", super::text());
    }
}
`,
    "backend/crates/codegen/Cargo.toml": manifest("codegen"),
    "backend/crates/codegen/src/lib.rs": literal(`codegen ${s.codegenSource}`),
    "backend/crates/testkit/Cargo.toml": manifest("testkit"),
    "backend/crates/testkit/src/lib.rs": literal(`testkit ${s.testkitSource}`),
    // The workspace "shared", with a project.
    "shared/Cargo.toml": `[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n\n[workspace.package]\nversion = "${s.sharedVersion}"\n`,
    "shared/crates/model/Cargo.toml": manifest("model", "", "version.workspace = true"),
    "shared/crates/model/src/lib.rs": text(
      s.modelSource === "broken"
        ? "missing"
        : `concat!("model ${s.modelSource} ", env!("CARGO_PKG_VERSION")).to_string()`,
    ),
    // Crates that the plugin's entry excludes, so that they have no project.
    "vendor/parser/Cargo.toml": manifest(
      "parser",
      `\n[dependencies]\nlexer = { path = "../lexer"${s.lexerFeature === "on" ? ', features = ["wide"]' : ""} }\n`,
    ),
    "vendor/parser/src/lib.rs": text(`format!("parser ${s.parserSource} {}", lexer::text())`),
    "vendor/lexer/Cargo.toml": manifest("lexer", "\n[features]\nwide = []\n"),
    "vendor/lexer/src/lib.rs": text(`format!("lexer ${s.lexerSource} {}", cfg!(feature = "wide"))`),
    "third_party/tiny/Cargo.toml": manifest("tiny", "", 'version = "0.1.1"'),
    "third_party/tiny/src/lib.rs": literal(`fork ${s.forkSource}`),
    // crates.io, replaced by a directory source with two versions of one crate.
    ...Object.fromEntries(
      ["0.1.0", "0.1.1"].flatMap((version) => [
        [`registry/tiny-${version}/Cargo.toml`, manifest("tiny", "", `version = "${version}"`)],
        [`registry/tiny-${version}/src/lib.rs`, literal(`tiny ${version}`)],
        [`registry/tiny-${version}/.cargo-checksum.json`, '{"files":{},"package":null}\n'],
      ]),
    ),
    // Declared files.
    "proto/greeting.proto": s.proto === "two" ? "message A {}\nmessage B {}\n" : "message A {}\n",
    ...(s.proto === "extra file" ? { "proto/more.proto": "message C {}\nmessage D {}\n" } : {}),
    "texts/a.txt": `banner a ${s.bannerText}\n`,
    "texts/b.txt": `banner b ${s.bannerText}\n`,
    "texts/hop.txt": { link: "b.txt" },
    "docs/banner.txt": {
      link: `../texts/${s.bannerLink === "through another link" ? "hop" : s.bannerLink}.txt`,
    },
    "assets/one/logo.txt": `logo one ${s.assetsText}\n`,
    "assets/two/logo.txt": `logo two ${s.assetsText}\n`,
    "assets/current": { link: s.assetsLink },
    // Tool configuration that the links and CLIPPY_CONF_DIR name.
    "tools/strict/clippy.toml": `too-many-arguments-threshold = ${s.clippyThreshold}\n`,
    "tools/lax/clippy.toml": "too-many-arguments-threshold = 9\n",
    "tools/cargo.toml": configured(`linked ${s.linkedConfig}`),
    "tools/narrow.toml": `max_width = ${s.rustfmtWidth}\n`,
    "tools/wide.toml": "max_width = 110\n",
  };

  const source = [
    '[source.crates-io]\nreplace-with = "local"\n',
    '[source.local]\ndirectory = "../registry"\n',
  ];
  const backendConfig = {
    none: [],
    rustflags: [noisy],
    env: [configured("backend")],
    include: [],
  }[s.backendConfig];
  const confDir = 'CLIPPY_CONF_DIR = { value = "../tools/strict", relative = true }\n';
  files["backend/.cargo/config.toml"] = [
    ...(s.redirection === "config paths" ? ['paths = ["../third_party/tiny"]\n'] : []),
    ...(s.backendConfig === "include" ? ['include = ["extra.toml"]\n'] : []),
    ...source,
    ...(s.redirection === "config patch"
      ? ['[patch.crates-io]\ntiny = { path = "../third_party/tiny" }\n']
      : []),
    ...backendConfig,
    // After the [env] table of the setting "env", which must not come twice.
    ...(s.clippyConfDir === "from Cargo's env"
      ? [s.backendConfig === "env" ? confDir : `[env]\n${confDir}`]
      : []),
  ].join("\n");
  files["backend/.cargo/extra.toml"] = s.includedConfig === "env" ? configured("included") : noisy;
  if (s.rootConfig !== "none") {
    files[s.rootConfig === "legacy env" ? ".cargo/config" : ".cargo/config.toml"] =
      s.rootConfig === "link"
        ? { link: "../tools/cargo.toml" }
        : s.rootConfig === "rustflags"
          ? noisy
          : configured(s.rootConfig);
  }

  const toolFile = (value: string, name: string, linked: Record<string, string>, own: string) => {
    if (value === "hidden file") {
      // Both tools prefer the name with a dot.
      files[`backend/.${name}`] = own;
      files[`backend/${name}`] = "";
    }
    if (value === "workspace") files[`backend/${name}`] = own;
    if (value === "crate") files[`backend/crates/server/${name}`] = own;
    if (value in linked) files[`backend/${name}`] = { link: `../tools/${linked[value]}` };
  };
  toolFile(
    s.clippyConfig,
    "clippy.toml",
    { "link to strict": "strict/clippy.toml", "link to lax": "lax/clippy.toml" },
    `too-many-arguments-threshold = ${s.clippyThreshold}\n`,
  );
  toolFile(
    s.rustfmtConfig,
    "rustfmt.toml",
    { "link to narrow": "narrow.toml", "link to wide": "wide.toml" },
    `max_width = ${s.rustfmtWidth}\n`,
  );

  if (s.serverTest !== "absent") {
    files["backend/crates/server/tests/extra.rs"] =
      `#[test]\nfn extra() {\n    assert!(server::text().contains("${s.serverTest === "passes" ? "server" : "nothing like it"}"));\n}\n`;
  }
  if (s.loudUtil === "extra member") {
    files["backend/crates/loud/Cargo.toml"] = manifest(
      "loud",
      '\n[dependencies]\nutil = { path = "../util", features = ["loud"] }\n',
    );
    files["backend/crates/loud/src/lib.rs"] = "";
  }
  if (s.toolchainFile === "rust-toolchain.toml") {
    files["backend/rust-toolchain.toml"] = `[toolchain]\nchannel = "${toolchain}"\n`;
  }
  if (s.toolchainFile === "rust-toolchain") {
    files["backend/rust-toolchain"] = `${toolchain}\n`;
  }
  if (s.dotenv !== "none") {
    files[".env"] = s.dotenv === "greeting" ? "GREETING=from dotenv\n" : "RUSTFLAGS=--cfg noisy\n";
  }

  const env: Record<string, string> = {};
  if (s.rustflags !== "unset") env.RUSTFLAGS = "--cfg shrill";
  if (s.profileVariable !== "unset") env.CARGO_PROFILE_DEV_OPT_LEVEL = "2";
  if (s.greeting !== "unset") env.GREETING = s.greeting;
  if (s.clippyConfDir === "strict" || s.clippyConfDir === "lax")
    env.CLIPPY_CONF_DIR = join(root, "tools", s.clippyConfDir);
  if (s.toolchainVariable === "set") env.RUSTUP_TOOLCHAIN = toolchain;
  return { files, env };
}

function place(root: string, before: Files, after: Files): void {
  const same = (a: Files[string], b: Files[string]) => JSON.stringify(a) === JSON.stringify(b);
  for (const [path, content] of Object.entries(before)) {
    if (!(path in after) || !same(content, after[path])) {
      rmSync(join(root, path), { force: true });
    }
  }
  for (const [path, content] of Object.entries(after)) {
    if (path in before && same(content, before[path])) continue;
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    if (typeof content === "string") writeFileSync(file, content);
    else symlinkSync(content.link, file);
  }
  // A crate that is gone must not leave its folder to `crates/*`.
  if (!("backend/crates/loud/Cargo.toml" in after)) {
    rmSync(join(root, "backend/crates/loud"), { recursive: true, force: true });
  }
}

const lockfiles = ["backend/Cargo.lock", "shared/Cargo.lock"];
// A patched "tiny" has no source, and the setting lockedTiny has no effect then.
const lockedTiny = /(name = "tiny"\nversion = ")[^"]+("\nsource = )/;

// The tasks under test, and how cargo runs them without the plugin.
const crates = ["server", "cli", "util"];
const targets = ["build", "check", "lint", "test", "fmt-check"] as const;
type Target = (typeof targets)[number];
const tasks = crates.flatMap((crate) => targets.map((target) => `${crate}:${target}`));

function cargo(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  merged = false,
): Promise<{ status: number | null; output: string; errors: string }> {
  return new Promise((resolve, reject) => {
    // Through a shell where the order of both streams matters.
    const child = merged
      ? spawn("sh", ["-c", 'exec cargo "$@" 2>&1', "sh", ...args], { cwd, env: cargoEnv(env) })
      : spawn("cargo", args, { cwd, env: cargoEnv(env) });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      // Two failures to start a tool would count as equal results.
      const missing = /^error: .* is not installed for the toolchain .*$/m.exec(output + errors);
      if (missing) reject(new Error(`This test needs Clippy and rustfmt: ${missing[0]}`));
      else resolve({ status, output, errors });
    });
  });
}

const cargoEnv = (env: Record<string, string>) =>
  testEnvironment({
    // rustc's incremental mode writes other bytes for the same input.
    CARGO_INCREMENTAL: "0",
    CARGO_NET_OFFLINE: "true",
    // The caller's variables and Cargo configuration must not move the target
    // folder, which resultsOf empties, or change the output that testSections
    // reads. Backtraces hold addresses that differ between runs.
    CARGO_TARGET_DIR: "target",
    CARGO_BUILD_BUILD_DIR: "target",
    CARGO_TERM_COLOR: "never",
    CARGO_TERM_QUIET: "false",
    CARGO_TERM_VERBOSE: "false",
    RUST_BACKTRACE: "0",
    RUST_LIB_BACKTRACE: "0",
    ...env,
  });

// Variables of the caller that would change what the edits do. Nx keeps them
// over the root's .env, for one.
const editedVariables =
  /^(GREETING|CONFIGURED|CLIPPY_CONF_DIR|RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_(BUILD|PROFILE)_\w+)$/;

/** The target folder of `cargo check` and Clippy. */
const checkFolder = "target-check";

interface CargoMessage {
  reason: string;
  package_id?: string;
  target?: { name: string; kind: string[] };
  profile?: { test: boolean };
  filenames?: string[];
  message?: { rendered: string };
}

const digest = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);

/**
 * What one cargo call compiles of each crate: the artifacts, with the content
 * of the final ones, and the diagnostics. A crate that does not compile lacks
 * artifacts.
 */
async function compiled(cwd: string, args: string[], env: Record<string, string>, final: boolean) {
  const run = await cargo(cwd, [...args, "--message-format=json"], env);
  const messages = run.output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as CargoMessage);
  const results = new Map<string, string>();
  for (const crate of crates) {
    const own = messages.filter((message) =>
      message.package_id?.replace(/[#@][^#@]*$/, "").endsWith(`/${crate}`),
    );
    const lines = own.map(({ reason, target, profile, filenames, message }) =>
      reason === "compiler-message"
        ? message.rendered
        : reason === "compiler-artifact"
          ? [
              "compiled",
              target.kind.join(),
              target.name,
              profile.test ? "test" : "",
              ...(final
                ? filenames.filter((file) => !file.endsWith(".rmeta")).map((file) => digest(file))
                : []),
            ].join(" ")
          : reason,
    );
    // Without a message at all, cargo refused the workspace.
    results.set(crate, messages.length === 0 ? run.errors : lines.sort().join("\n"));
  }
  return { status: run.status, results };
}

/** Each crate's part of the output of `cargo test`, without run times. */
function testSections(output: string): Map<string, string> {
  const sections = new Map<string, string>();
  let crate = "";
  for (const line of output.split("\n")) {
    const header =
      /^\s+Running .*\/(\w+)-[0-9a-f]+\)$/.exec(line) ?? /^\s+Doc-tests (\w+)$/.exec(line);
    // What follows the last crate sums up all of them.
    if (/^error: \d+ targets? failed/.test(line)) crate = "";
    // The integration test "extra" belongs to server.
    if (header) crate = header[1] === "extra" ? "server" : header[1];
    const text = line
      .replace(/finished in [\d.]+s/, "finished")
      .replace(/-[0-9a-f]{16}\)/, ")")
      .replace(/' \(\d+\) panicked/, "' panicked");
    sections.set(crate, `${sections.get(crate) ?? ""}${text}\n`);
  }
  return new Map([...sections].map(([name, section]) => [name, section.trim()]));
}

/** The results that cargo gives the tasks in the state on disk, from an empty target folder. */
async function resultsOf(
  root: string,
  wanted: string[],
  stateEnv: Record<string, string>,
  dotenv: string | undefined,
): Promise<Map<string, string>> {
  // Nx loads the root's .env under the command's environment.
  const [name, value] = (dotenv ?? "").trim().split(/=(.*)/);
  const env = name === "" ? stateEnv : { [name]: value, ...stateEnv };
  const results = new Map<string, string>();
  const wants = (target: Target) => crates.filter((crate) => wanted.includes(`${crate}:${target}`));
  const cwd = join(root, "backend");
  for (const folder of ["target", checkFolder]) {
    rmSync(join(cwd, folder), { recursive: true, force: true });
  }
  const formatted = wants("fmt-check").map(async (crate) => {
    const { status, output } = await cargo(cwd, ["fmt", "-p", crate, "--", "--check"], env);
    results.set(`${crate}:fmt-check`, `status ${status}\n${output}`);
  });
  const compile = async (
    target: Target,
    args: string[],
    { final = false, folder = "target" } = {},
  ) => {
    const own = wants(target);
    if (own.length === 0) return;
    const folders = { CARGO_TARGET_DIR: folder, CARGO_BUILD_BUILD_DIR: folder };
    const run = await compiled(cwd, args, { ...env, ...folders }, final);
    for (const crate of own) results.set(`${crate}:${target}`, run.results.get(crate));
  };
  // These two share little with the build and the tests, and run beside them.
  const checked = (async () => {
    const all = ["--workspace", "--all-targets", "--keep-going"];
    await compile("check", ["check", ...all], { folder: checkFolder });
    await compile("lint", ["clippy", ...all], { folder: checkFolder });
  })();
  const built = (async () => {
    await compile("build", ["build", "--workspace", "--keep-going"], { final: true });
    const tested = wants("test");
    if (tested.length > 0) {
      // `cargo test --no-run` stops at the first crate that does not compile, and
      // which others it has built by then differs between runs.
      const buildTests = ["build", "--workspace", "--tests", "--keep-going"];
      const { status, results: builds } = await compiled(cwd, buildTests, env, false);
      if (status === 0) {
        const all = ["test", "--workspace", "--no-fail-fast"];
        const shown = [...all, "--", "--show-output", "--test-threads=1"];
        const sections = testSections((await cargo(cwd, shown, env, true)).output);
        for (const crate of tested) {
          if (!sections.has(crate)) throw new Error(`cargo test printed no section for ${crate}`);
          results.set(`${crate}:test`, sections.get(crate));
        }
      } else {
        // Cargo runs no test when one crate does not compile. Only the crates
        // that do not compile themselves have a result then.
        for (const crate of tested) {
          const build = builds.get(crate);
          if (!/^compiled .* test$/m.test(build)) results.set(`${crate}:test`, build);
        }
      }
    }
  })();
  // Every cargo has to end before the caller changes or removes the folder.
  const ended = await Promise.allSettled([checked, built, ...formatted]);
  for (const end of ended) if (end.status === "rejected") throw end.reason;
  return results;
}

interface KeyedState extends State {
  seed: number;
  /** The number of edits since the start of the walk. */
  step: number;
  keys: Record<string, string>;
}

function describeWalk(seed: number): string {
  const { start, edits } = walkOf(seed);
  const changed = settingNames.filter((setting) => start[setting] !== table[setting][0]);
  return [
    `Seed ${seed} starts with ${changed.map((setting) => `${setting} = ${start[setting]}`).join(", ")}`,
    ...edits.map(({ setting, value }, index) => `  ${index + 1}. ${setting} -> ${value}`),
  ].join("\n");
}

const nxJson: FileChanges = {
  "nx.json": (current) => {
    const json = JSON.parse(current);
    const exclude = ["vendor/**", "third_party/**", "registry/**"];
    json.plugins = json.plugins.map((plugin: string) => ({ plugin, exclude }));
    return JSON.stringify(json);
  },
};

/** The states of a walk with the keys of the tasks. No earlier walk leaves a trace in them. */
async function hashWalk(
  workspace: FixtureWorkspace,
  seed: number,
  toolchain: string,
): Promise<KeyedState[]> {
  const { start, edits } = walkOf(seed);
  const states: KeyedState[] = [];
  const settings: Record<string, string> = { ...start };
  const lockfile = join(workspace.root, lockfiles[0]);
  const lock = () => readFileSync(lockfile, "utf8");
  let placed: Files = {};
  let resolved = "";
  workspace.reset(nxJson);
  for (const [step, edit] of [undefined, ...edits].entries()) {
    if (edit !== undefined) settings[edit.setting] = edit.value;
    const { files, env } = render(settings as Settings, workspace.root, toolchain);
    place(workspace.root, placed, files);
    placed = files;
    // Cargo keeps a locked version that still fits, so the edit rewrites it.
    const lockTiny = () =>
      writeFileSync(lockfile, lock().replace(lockedTiny, `$1${settings.lockedTiny}$2`));
    lockTiny();
    // The lockfile task takes longer than the hashes, and it changes nothing
    // while what cargo resolves the packages from stays the same.
    const resolvedFrom = () =>
      JSON.stringify([
        Object.entries(files).filter(([path]) => /Cargo\.toml$|\.cargo\/|toolchain/.test(path)),
        env.RUSTUP_TOOLCHAIN,
        lock(),
      ]);
    try {
      if (resolvedFrom() !== resolved) {
        await runLockfileTasks(workspace, env);
        // Cargo locks the newest version where the package had no entry before.
        const written = lock();
        lockTiny();
        if (lock() !== written) await runLockfileTasks(workspace, env);
      }
      resolved = resolvedFrom();
      const hashes = await workspace.hashTasks(tasks, { env });
      states.push({
        seed,
        step,
        files: {
          ...files,
          ...Object.fromEntries(
            lockfiles.map((path) => [path, readFileSync(join(workspace.root, path), "utf8")]),
          ),
        },
        env,
        keys: Object.fromEntries(tasks.map((task) => [task, hashes[task].value])),
      });
    } catch (error) {
      throw new Error(`Hashing failed after edit ${step}: ${error.message}\n${describeWalk(seed)}`);
    }
  }
  return states;
}

/** The lines that only one of the two results has. */
function difference(before: string, after: string): string {
  const [a, b] = [before.split("\n"), after.split("\n")];
  return [
    ...a.filter((line) => !b.includes(line)).map((line) => `- ${line}`),
    ...b.filter((line) => !a.includes(line)).map((line) => `+ ${line}`),
  ].join("\n");
}

// @mara verifies REQ-INPUT-FILES
// @mara verifies REQ-BUILD-SCRIPT-INPUTS
// @mara verifies REQ-ENV-ALLOWLIST
// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "never shares a key between states in which cargo gives other results",
  async () => {
    for (const name of Object.keys(process.env)) {
      if (editedVariables.test(name)) delete process.env[name];
    }
    const seedVariable = process.env.NX_RUST_CACHE_HITS_SEED;
    const walksVariable = process.env.NX_RUST_CACHE_HITS_WALKS;
    const chosen = seedVariable !== undefined || walksVariable !== undefined;
    const first = Number(seedVariable ?? defaultSeeds[0]);
    const walks = Number(walksVariable ?? 1);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(walks) || walks < 1) {
      throw new Error("The seed must be an integer and the number of walks a positive one.");
    }
    const seeds = chosen
      ? Array.from({ length: walks }, (_, index) => first + index)
      : defaultSeeds;
    const toolchain = anotherToolchain();
    const workspace = FixtureWorkspace.create("cross-workspace-path");
    try {
      const states: KeyedState[] = [];
      for (const seed of seeds) {
        states.push(...(await hashWalk(workspace, seed, toolchain)));
      }
      const holders = new Map<string, KeyedState[]>();
      for (const state of states) {
        for (const task of tasks) {
          const key = `${task} ${state.keys[task]}`;
          holders.set(key, [...(holders.get(key) ?? []), state]);
        }
      }

      const results = new Map<KeyedState, Map<string, string>>();
      workspace.reset(nxJson);
      let placed: Files = {};
      for (const state of states) {
        const wanted = tasks.filter(
          (task) => holders.get(`${task} ${state.keys[task]}`).length > 1,
        );
        place(workspace.root, placed, state.files);
        placed = state.files;
        const dotenv = state.files[".env"] as string | undefined;
        results.set(state, await resultsOf(workspace.root, wanted, state.env, dotenv));
      }
      const wrong: string[] = [];
      const compared: Record<string, number> = Object.fromEntries(tasks.map((task) => [task, 0]));
      for (const [key, sharing] of holders) {
        const task = key.split(" ")[0];
        const known = sharing.filter((state) => results.get(state).has(task));
        for (const [index, after] of known.slice(1).entries()) {
          const before = known[index];
          const [a, b] = [before, after].map((state) => results.get(state).get(task));
          compared[task]++;
          if (a === b) continue;
          const walks = [...new Set([before.seed, after.seed])];
          wrong.push(
            [
              `${task} keeps its key, but cargo gives another result after edit ${after.step} of seed ${after.seed} than after edit ${before.step} of seed ${before.seed}.`,
              `Replay with NX_RUST_CACHE_HITS_SEED=${before.seed} NX_RUST_CACHE_HITS_WALKS=${after.seed - before.seed + 1}`,
              difference(a, b),
              ...walks.map(describeWalk),
            ].join("\n"),
          );
        }
      }
      // The first wrong hits, so that the output stays readable.
      if (wrong.length > 0) {
        throw new Error(`${wrong.length} wrong cache hits\n\n${wrong.slice(0, 3).join("\n\n")}`);
      }
      // A default run that compares nothing, or only failures to start a tool,
      // would pass whatever the keys hold.
      const idle = tasks.filter((task) => compared[task] === 0);
      const failing = targets.filter(
        (target) =>
          ![...results.values()].some((result) =>
            /^(compiled |test result: ok|status 0$)/m.test(result.get(`util:${target}`) ?? ""),
          ),
      );
      expect(chosen ? [] : [...idle, ...failing]).toEqual([]);
    } finally {
      workspace.remove();
    }
  },
  timeout,
);
