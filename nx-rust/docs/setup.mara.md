# Setup and compatibility

Install the 1.0 release candidate from the npm `next` tag.

## What you need

|       | Supported       |
| ----- | --------------- |
| Nx    | 24              |
| Cargo | 1.91 and later  |
| Host  | Linux and macOS |

CI runs on Linux only. Report any differences on macOS. Windows hosts are
outside the scope of v1.

If Nx or Cargo is too old, the error shows the installed and required
versions. A newer Nx major needs to pass the end-to-end suite before the
plugin supports it. To try it anyway, set `NX_RUST_ALLOW_UNSUPPORTED_NX=true`.
The plugin warns and continues. Cache keys and batching may differ on that
major.

Install the tools your targets need. The plugin installs none of them.

| Tool                                                                | Needed for                                                                         |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A Rust toolchain: `cargo` and `rustc` on `PATH`, with rustup or not | Everything                                                                         |
| [cargo-nextest](https://nexte.st)                                   | `testRunner = "nextest"`                                                           |
| [cargo-affected](https://github.com/max-sixty/cargo-affected)       | `affectedTests = true`                                                             |
| The `llvm-tools` component (`llvm-cov` and `llvm-profdata`)         | The `coverage-baseline` target that `affectedTests = true` adds                    |
| [cargo-hakari](https://docs.rs/cargo-hakari)                        | The `hakari` feature-unification strategy                                          |
| [cargo-audit](https://crates.io/crates/cargo-audit)                 | The `audit` target                                                                 |
| [cargo-deny](https://crates.io/crates/cargo-deny)                   | The `deny` target, which a workspace has only with a cargo-deny configuration file |
| The `wasm-bindgen` CLI and the wasm target                          | `wasm-build`                                                                       |
| The napi CLI                                                        | `napi-build`                                                                       |

Every machine that runs Nx needs Cargo, even for JS tasks. Nx queries Cargo
to build the project graph. Skipping Rust projects would give that machine
different cache keys.

`nx add` reports missing tools for your settings. A task that needs a missing
tool fails with instructions to install it.

## Adding the plugin

```sh
nx add @convesoft/nx-rust@next
```

Nx installs the package, updates `package.json` and the lockfile, then runs
`init`. The generator registers nx-rust in `nx.json`. It leaves crates,
Cargo manifests and `.cargo/config.toml` untouched.

Rust and JS projects share target names. To keep defaults such as
`build.dependsOn` from reaching Rust targets, `init` adds any missing
executor entries to `targetDefaults`.

```json
{
  "targetDefaults": {
    "build": { "dependsOn": ["^build"], "cache": true },
    "@convesoft/nx-rust:cargo": {},
    "@convesoft/nx-rust:cargo-outputs": {},
    "@convesoft/nx-rust:run": {},
    "@convesoft/nx-rust:lockfile": {},
    "@convesoft/nx-rust:release-publish": {}
  }
}
```

Nx uses the executor entry before a [target name default](targets.mara.md#target-defaults-that-reach-rust-targets).
Existing entries and plugin options survive repeated runs.

Before writing `nx.json`, `init` checks that Nx can build the proposed graph.
If Cargo is missing or two crates share a project name, the package stays
installed and `nx.json` stays unchanged. Fix the problem and rerun
`nx add @convesoft/nx-rust@next`.

The report lists new entries and graph warnings. It also covers these cases.

- Missing tools required by your settings produce warnings. Other missing
  tools appear on one line. This includes cargo-audit, which only `audit` needs.
- For each Cargo build directory inside the repository, `init` shows
  [how to move it](caching.mara.md#cargos-two-directories).
- Without a `Cargo.toml`, `init` still registers the plugin and explains how
  to create your first crate.

Check the result with these commands.

```sh
nx show projects          # your crates are listed
nx graph                  # with their dependencies
nx run-many -t lint test  # Rust and JS together
```

To register the installed package by hand, add these entries to `nx.json`.

```json
{
  "plugins": ["@convesoft/nx-rust"],
  "targetDefaults": {
    "@convesoft/nx-rust:cargo": {},
    "@convesoft/nx-rust:cargo-outputs": {},
    "@convesoft/nx-rust:run": {},
    "@convesoft/nx-rust:lockfile": {},
    "@convesoft/nx-rust:release-publish": {}
  }
}
```

### Several checkouts of one repository

Nx 24 normally shares the local cache between linked Git worktrees and
clones it identifies as the same workspace. Setting `cacheDirectory` in
`nx.json`, `NX_CACHE_DIRECTORY`, `NX_WORKSPACE_DATA_DIRECTORY` or
`NX_PROJECT_GRAPH_CACHE_DIRECTORY` disables the default sharing.

A hit for `check`, `lint`, `fmt-check` or `test` restores only the result.
A `build` hit also restores executables. Paths compiled into them, such as
`env!("CARGO_MANIFEST_DIR")`, still name the original checkout. See
[how to give each checkout its own build keys](caching.mara.md#sharing-the-cache-between-checkouts).

## Creating crates

```sh
nx g @convesoft/nx-rust:library rust/crates/core
nx g @convesoft/nx-rust:binary rust/crates/cli --name my-cli
```

| Option      | Meaning                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `directory` | The crate's folder, the first argument. As with Nx's own generators, it is relative to the folder you run `nx` in. |
| `--name`    | The package name. Without it, the crate is named after its folder.                                                 |
| `--edition` | The Rust edition. Without it, the crate takes the workspace's `edition`, or Cargo's default.                       |

Both generators run `cargo new --vcs none`. Cargo adds the crate to the
enclosing workspace unless a glob already covers it. The plugin also finds
crates you create with plain `cargo new`.

- Outside every Cargo workspace the crate is a standalone crate, with its own
  `Cargo.lock` and build directory, and the generator says so.
- In a folder that the enclosing workspace lists under `exclude`, the generator
  stops instead of overriding your `exclude`.
- `--dry-run` prints the cargo command and changes nothing.

If you run `cargo new` yourself, pass `--vcs none` when the folder above the new
crate does not exist yet. Otherwise Cargo creates a git repository inside the
crate, even within your repository.

Migrating from `@monodon/rust` is not part of v1.

## Error messages and warnings

Messages name the problem, where it occurred and how to fix it. They have no
error codes. Graph errors block every command that needs the graph, including
JS tasks. A missing optional tool blocks only the task that needs it.

The Nx daemon logs graph warnings in `.nx/workspace-data/d/daemon.log`.
Run `NX_DAEMON=false nx show projects` to see the current warnings directly.
The plugin also reports them in `nx add` and at the start of each affected
task that runs. Use `--output-style=static` if the terminal UI or CI hides
output for successful tasks.

With `workspace-build` or `cargo`, the workspace's cache keys can depend on
member manifests and local crates outside that Cargo workspace. If Nx cannot
see one of them, graph creation reports it once per affected workspace.
Each member project and the workspace project repeat the warning when
their tasks run.
See [how to cover the missing files](caching.mara.md#what-is-in-a-cache-key).

On a cache hit, Nx replays the stored task output. Most project warnings
affect the [cache key](caching.mara.md#what-is-in-a-cache-key), but warnings
about [unhashed Cargo configuration](caching.mara.md#cargo-configuration-that-nx-does-not-hash),
[unhashed Clippy configuration](caching.mara.md#unhashed-clippy-configuration),
and [unhashed rustfmt settings](caching.mara.md#unhashed-rustfmt-configuration)
do not. Even with a fresh graph, a cached task can show an old warning or
omit a new one.

The daemon does not watch files outside the repository. When you add,
edit or remove one of these files, the warning can appear or disappear
only when Nx rebuilds the graph. Run `nx reset` to stop the daemon and
clear the local task cache.

Exclude Cargo output from your source hashes. Local Git exclusions do not
apply to other clones or CI, so the plugin warns even if they cover
`target`. Add this pattern to `.gitignore` or `.nxignore`.

```gitignore
target/
```

## Requirements

---

<a id="01M78FHG7FES2FR7DNAAPSDVWE"></a>

### Support Nx 24, Cargo 1.91+, Linux and macOS

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-COMPATIBILITY                                               |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Support Nx 24 and Cargo 1.91 or later on Linux and macOS. The peer range lists only Nx majors that passed the end-to-end suite. Reject unsupported versions and report the versions found and required. Only a newer Nx major can proceed with a warning when `NX_RUST_ALLOW_UNSUPPORTED_NX=true`.

---

<a id="01M78FHG7FCBH4HM2R3S09S9KV"></a>

### Set up the plugin with nx add

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-INIT                                                        |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

`nx add` registers nx-rust in `nx.json`, fills in missing executor defaults and reports missing tools. Repeated runs preserve user settings. If the proposed graph fails, leave `nx.json` unchanged. Never write into crates during setup.

---

<a id="01M78FHG7F7C38X583EWPV1J5J"></a>

### Generate library and binary crates

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-CRATE-GENERATORS                                            |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

The `library` and `binary` generators use `cargo new --vcs none`. Add the crate to its enclosing workspace, reject excluded directories and create a standalone crate outside a workspace. A dry run changes no files.

---

<a id="01M78FHG7FGW9BB3M4MCE52PEG"></a>

### Say what is missing and how to fix it

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-DIAGNOSTICS                                                  |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

Report a missing tool, unsupported version or conflicting setting as soon as the problem is known. Identify the affected crate, workspace or option and give a remedy. Never install tools or omit a broken project to complete the graph. Apply the [newer Nx exception](#01M78FHG7FES2FR7DNAAPSDVWE).

When workspace-wide cache keys need a member manifest or an external local
dependency that Nx cannot see, warn every affected member project and the
workspace project. Under `workspace-build` and `cargo`, group these warnings
by workspace and missing manifest or dependency folder during graph creation.
Give a remedy that covers all affected keys.

If only ignored or excluded members reach a path dependency, Cargo can
fail to report it because its own workspace has a missing or invalid
member manifest or duplicate package names. Warn the same projects once
per workspace and dependency folder. Include Cargo's error, the cache
impact, and how to retry. Keep the error fatal if Nx supplies the broken
manifest or a project reaches the dependency by path. This includes paths
from a crate that `[patch]`, `[replace]` or `paths` can select for a project,
even if a hidden member also reaches that crate or dependency. If only
hidden members can use the replacement, apply the workspace warning
and cache policy to its path dependencies.

---

<a id="01M78FHG7F8PRTX5Q1T77QNQ1K"></a>

### Write Cargo files only when asked to

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-NO-MANIFEST-WRITES                                          |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Only generators, release and explicit update tasks may edit `Cargo.toml`, `Cargo.lock` or `.cargo/config.toml`. Cargo may update the lockfile as it would on a direct run, including during the workspace lockfile task. Locked mode prevents that update.
