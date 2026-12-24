# Targets

nx-rust infers crate and workspace targets from Cargo metadata. Set
[`testRunner`](testing.mara.md) to choose between Cargo and nextest.
Compatible tasks [share Cargo calls](execution.mara.md).

| Target                     | Runs                                                                 | Exists on                                                                     | Cached | Outputs                                                                 |
| -------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------- |
| `build`                    | `cargo build`                                                        | Every crate                                                                   | Yes    | Final artifacts only: executables, `cdylib` and `staticlib` files       |
| `check`                    | `cargo check --all-targets`                                          | Every crate                                                                   | Yes    | None; the result only                                                   |
| `lint`                     | `cargo clippy --all-targets`                                         | Every crate                                                                   | Yes    | None; the result only                                                   |
| `test`                     | `cargo test` or nextest                                              | Every crate                                                                   | Yes    | With nextest, the crate's [JUnit report](testing.mara.md#junit-reports) |
| `fmt-check`                | `cargo fmt --check`                                                  | Every crate                                                                   | Yes    | None; the result only                                                   |
| `fmt`                      | `cargo fmt`                                                          | Every crate                                                                   | No     | None                                                                    |
| `bench`                    | `cargo bench`                                                        | Crates with a bench target                                                    | No     | None                                                                    |
| `run`                      | `cargo run`                                                          | Crates with a binary target                                                   | No     | None                                                                    |
| `napi-build`, `wasm-build` | See [napi and wasm artifacts](artifacts.mara.md)                     | Crates that produce that artifact                                             | Yes    | The package files                                                       |
| `nx-release-publish`       | `cargo publish`                                                      | Crates without `publish = false`, apart from a hack crate                     | No     | None                                                                    |
| `doc`                      | `cargo doc --no-deps --workspace`                                    | The workspace project                                                         | Yes    | The workspace's whole doc folder                                        |
| `audit`                    | `cargo audit`                                                        | The workspace project                                                         | No     | None                                                                    |
| `deny`                     | `cargo deny check`                                                   | The workspace project, where cargo-deny is set up                             | No     | None                                                                    |
| `update`                   | `cargo update`                                                       | The workspace project                                                         | No     | None                                                                    |
| `lockfile`                 | `cargo update --workspace`, then a digest per crate                  | The workspace project                                                         | No     | The digests, in `.nx/workspace-data`                                    |
| `hakari-check`             | `cargo hakari generate --diff`, `cargo hakari manage-deps --dry-run` | The workspace project, where the workspace uses the `hakari` feature strategy | No     | None                                                                    |
| `coverage-baseline`        | `cargo affected collect`, then the record of its context             | The workspace project, where the workspace turns on `affectedTests`           | No     | None                                                                    |

Commands start in the [Cargo workspace root](caching.mara.md#where-cargo-runs).
Crate targets pass the package ID to `-p`. The two formatting targets pass
the package name. Use [`--verbose`](caching.mara.md#seeing-the-command) to
see the exact command.

```sh
nx test api                     # one crate
nx run-many -t lint test        # every project, JS and Rust
nx affected -t lint test build  # only what the change affects
nx run api:run -- --port 3000   # run a binary with arguments
nx test api --test=performance  # one integration test target
```

[Configure](configuration.mara.md) target names in the plugin options.
Set target options per crate or workspace.

## Checking all targets

By default, `check` and `lint` pass `--all-targets` to cover tests, benches,
and examples. If your benches need nightly Rust and you use stable, set
`allTargets = false` in both `[package.metadata.nx.targets.check.options]`
and `[package.metadata.nx.targets.lint.options]`.

## Warnings

`lint` fails when `cargo clippy` fails. To treat warnings as errors, choose
one of Cargo's settings.

- Set lint levels in `[lints]` or `[workspace.lints]` in the manifest.
- Set `build.warnings = "deny"` in `.cargo/config.toml`, or use
  `CARGO_BUILD_WARNINGS=deny` for one run. Cargo before 1.97 ignores both.
- Set `RUSTFLAGS="-D warnings"`. This rebuilds every dependency.

```toml
# rust/.cargo/config.toml
[build]
warnings = "deny"
```

The cache key includes each setting. Cargo ignores `build.warnings` when it
prints JSON. nx-rust applies the setting for shared and whole-workspace
`build`, `check`, and `lint` commands and for every `napi-build` and
`wasm-build` compile. A denied warning fails every task in the same command.
Under `workspace-build`, only warnings for the combined feature set apply.
For plain single-crate commands and test steps, Cargo decides whether to fail.

## Running binaries

Use `nx run api:run` to run a binary. Pass its arguments after `--` or with
`--args`.

```sh
nx run api:run -- --port 3000
nx run api:run --bin server --args="--port 3000"
```

Use `--args=` once when you also pass options such as `--bin`, or when a
binary argument shares a name with a target option such as `--profile`.
Nx can drop unknown flags before `--` or reject a conflicting argument.
Quotes inside `--args` group words without shell expansion. For a number alone,
use `--args=" 3000"` or put it after `--` so Nx treats it as text.

For multiple binaries, set `default-run` in `[package]`, set the target's
`bin` option, or run `nx run api:run --bin=migrate`. Otherwise Cargo lists
the binaries and stops.

By default, dependent tasks wait for the binary to exit. To start tests
against a running server, mark `run` as continuous and set a readiness check.

```toml
# rust/crates/api/Cargo.toml
[package.metadata.nx.targets.run]
continuous = true
readyWhen = { port = 3000 }
```

A dependency with `"waitFor": "ready"` lets the dependent task start when the
port answers. Source changes do not restart the binary.
`nx run-many -t run` starts a separate Cargo process per task.

`run` is uncached and can overwrite the executable that `build` produces.
Nx does not order these tasks. Avoid mixing `run` with `build` or `test` for
the same crate in one command if their options differ. Nx could cache the
wrong executable, or the tests could run it.

## Tests that build a crate's binaries

For a crate with an integration test, `cargo test` rebuilds its binaries
with dev-dependencies and `[profile.test]`. It overwrites the executables
that `cargo build` wrote, such as `target/debug/api`. Tests use that path
through `CARGO_BIN_EXE_api`.

To keep the correct executable in the build cache, `test` waits for the
crate's `build`. Under `workspace-build`, each test run compiles the whole
workspace. Every `test` waits for all builds that write these binaries.

```sh
nx test api                   # runs or restores api:build, then runs api:test
nx test core                  # also runs or restores api:build first
nx run-many -t build test     # the tests start once those builds have ended
```

This ordering applies to crates with a binary and an integration test in
`tests/` or `[[test]]`, or a bench with `test = true`. A `[[test]]` with
`test = false` still counts because you can [select it by name](testing.mara.md#one-test-target).
Examples, unit tests, doctests, and ordinary benches do not count.

- On a cold build, Cargo may compile two versions of the executable. Under
  `workspace-build`, a change to `api` can rerun every crate's tests because
  Nx includes task dependencies in the cache key and in `nx affected`.
- After both tasks run, the test executable stays on disk. The next
  `nx build api` builds or restores the ordinary executable.
- Keep the inferred order with `"dependsOn": ["...", "^codegen"]`. If you
  remove the order and request both tasks, `test` fails before Cargo runs.
  A test alone still runs. A continuous dependency only preserves this order
  if it depends on `build` directly or indirectly.
- Concurrent Nx commands, conflicting `run` options, and crates with identical
  binary names can still overwrite each other's files.

## Workspace-level targets

Each [workspace project](workspaces.mara.md#workspace-level-tasks) has targets
for the whole Cargo workspace.

- `doc` generates one site with a shared search index. A cache hit restores
  the whole `doc` folder. If workspaces share an artifact directory, Nx
  disables caching for `doc` to protect the other workspace's pages. To
  document dependencies too, set `noDeps = false` in
  `[workspace.metadata.nx.project.targets.doc.options]`.
- `audit` reads `Cargo.lock` and the workspace root's `.cargo/audit.toml`.
- `deny` requires `deny.toml`, `.deny.toml`, or `.cargo/deny.toml` in the
  workspace root. Without a configuration, cargo-deny rejects every license.
- `update` writes `Cargo.lock` even in locked mode.
- `lockfile` refreshes `Cargo.lock` and writes each crate's dependency digest.
  Every cached crate task except `fmt-check` waits for that digest. Under
  `hakari`, only crates that reach an updated dependency rerun.
  Under `workspace-build` and `cargo`, [all crates rerun](caching.mara.md#lockfile-changes).
- `hakari-check` runs after `lockfile` under `hakari`. A stale
  [hack crate](execution.mara.md#when-the-hack-crate-is-enough) blocks the
  same tasks.
- `coverage-baseline` updates the [coverage baseline](ci.mara.md#the-coverage-baseline)
  and its context when you enable `affectedTests`.

```sh
nx run-many -t audit deny   # every workspace
```

Only `doc` supports caching among these targets. New RustSec advisories can
change the result of `audit` and `deny` even if `Cargo.lock` stays the same.
`nx affected` selects both when the lockfile, root manifest, or tool
configuration changes. A member manifest change also selects `deny`.

Tool installation does not affect target inference. A task that needs a
[missing tool](setup.mara.md) tells you how to install it.

## No `^build` between crates

Cargo builds dependencies itself. Nx tracks dependency changes through
`^` inputs. Adding `^build` queues extra Cargo processes behind the build lock.

Check `targetDefaults` in `nx.json`. This entry reaches Rust builds unless
an executor entry takes precedence.

```json
{
  "targetDefaults": {
    "build": { "dependsOn": ["^build"] }
  }
}
```

This replaces the inferred `dependsOn` and loses the workspace's `lockfile`
task, so graph creation fails. With `["...", "^build"]`, Nx keeps the
inferred dependencies and adds `^build`. The plugin warns in that case.

JS consumers should [depend on the artifact target](artifacts.mara.md#depending-on-an-artifact-from-js).
If a JS consumer also declares `^build`, Nx runs the merged project's `build`.
The inferred Rust build stops at `lockfile` and, when applicable, `hakari-check`.
A [JS script or target](artifacts.mara.md#a-crate-that-is-also-a-js-package)
that replaces it can have its own `^build` dependencies.

## Target defaults that reach Rust targets

Nx prefers a `targetDefaults` entry keyed by executor over a name or glob.
Defaults replace `dependsOn`, `inputs`, `outputs`, and `cache` on matching
targets. Use `"..."` in a list to keep inferred entries.

An exclusion can still remove a file. For example, `["...", "!{projectRoot}/src/**/*"]`
keeps the original patterns but lets a Rust source edit reuse a passing check.
Graph creation fails in that case. Remove the exclusion or limit the entry
to the projects that need it. Check named inputs too. On the workspace
project, adding `production` can pull in `default` and exclude `Cargo.lock`
from `audit` and `update`.

[`nx add`](setup.mara.md#adding-the-plugin) adds empty entries for missing
executors. If an older setup lacks the `cargo-outputs` entry, run
`nx g @convesoft/nx-rust:init` or add `"@convesoft/nx-rust:cargo-outputs": {}`.
Defaults keyed by `@convesoft/nx-rust:cargo` do not reach
[`cargo-outputs` tasks](execution.mara.md#two-batches).

The plugin checks inferred Rust targets during graph creation. `nx add`
checks them before writing files. Defaults also apply to [extra targets](configuration.mara.md#changing-an-inferred-target)
you define in Cargo metadata, but the plugin does not check those.

| What the entry does to a Rust target                                                                                                                     | Report  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Turns on caching that the plugin leaves off                                                                                                              | Error   |
| Replaces the `inputs` or `outputs` that the plugin declares                                                                                              | Error   |
| Replaces its `dependsOn`, which loses the dependency on `lockfile` or `hakari-check` or, on a `test` that waits for its crate's `build`, on that `build` | Error   |
| Adds a dependency on tasks of other projects, such as `^build`                                                                                           | Warning |

This includes targets with `cache = false` in Cargo metadata and builds with
[uncacheable outputs](caching.mara.md#what-is-stored). If `project.json`
or `package.json` enables caching on an uncached target, its task fails
before Cargo runs.

Errors block graph creation. Adding or removing an entry that triggers a
[warning](setup.mara.md#error-messages-and-warnings) changes the affected
tasks' cache keys. If Nx already has a result for the new key, it replays
that run's output. A diagnostic names the entry, projects, targets, and
possible fixes.

```text
The targetDefaults entry "build" in nx.json changes targets that nx-rust infers:
  - It replaces the inputs that nx-rust declares for "build", so that the cache key and nx affected miss files or settings that the task depends on. In api (rust/crates/api/Cargo.toml).
To narrow the entry (https://github.com/convesoft/nx-rust/blob/main/nx-rust/docs/targets.mara.md#target-defaults-that-reach-rust-targets), do one of these:
  - Give the entry a "filter" that leaves these projects out, ...
  - Add an empty entry keyed by the executor of these targets, "@convesoft/nx-rust:cargo-outputs": {}. ...
  - Keep what nx-rust declares by putting "..." into the entry's "inputs" list, as in ["...", <your entries>].
```

If nx-rust cannot identify which entry enabled caching or added dependencies,
it warns and lists the changed fields. Inspect `sourceMap` in
`nx show target <project>:<target> --json` to find their source.

Neither nx-rust nor `nx add` edits existing entries. Choose a fix.

- Write the entry as a list and add a `filter` for projects or executors.
  This example assumes you set the `lang:rust` tag in
  `[workspace.metadata.nx]`.

  ```json
  {
    "targetDefaults": {
      "build": [
        {
          "filter": { "projects": ["!tag:lang:rust"] },
          "dependsOn": ["^build"],
          "cache": true
        }
      ]
    }
  }
  ```

- Add an empty entry for the Rust executor to keep name-based defaults away.
  Find the executor with `nx show project <crate> --json`.

  | Executor                             | Targets                                         |
  | ------------------------------------ | ----------------------------------------------- |
  | `@convesoft/nx-rust:cargo-outputs`   | `build`, `napi-build`, `wasm-build`, `doc`      |
  | `@convesoft/nx-rust:run`             | `run`                                           |
  | `@convesoft/nx-rust:lockfile`        | `lockfile`, `hakari-check`, `coverage-baseline` |
  | `@convesoft/nx-rust:release-publish` | `nx-release-publish`                            |
  | `@convesoft/nx-rust:cargo`           | Other Cargo targets                             |

- If the entry already names the executor, remove the field in the message
  or extend its list, as in `"inputs": ["...", "{workspaceRoot}/.tool-versions"]`.

## Other plugins that reach Rust targets

Nx merges later plugins over nx-rust, then applies the crate's `project.json`
and `package.json`. A plugin that supplies its own executor or command
replaces the whole target. For example, Jest can replace Cargo's `test`.

A plugin that extends a Rust target must preserve its `inputs`, `outputs`,
and `dependsOn`. Graph creation fails if the plugin removes entries or
narrows inputs with patterns such as `"!{projectRoot}/src/**/*"` or new
definitions of named inputs. If a plugin enables caching on an uncached
target, the task fails before Cargo runs.

Use `exclude` on the other plugin in `nx.json`, or make it keep the lists
with `"..."`. Put deliberate overrides in the crate's `project.json`.

When an exclusion or a changed dependency input could narrow the key,
the plugin compares the files in Nx's hash plans with and without the
change. It follows Cargo dependencies, including a crate's `^default`
input. Edges added only by other plugins or `implicitDependencies` are
outside this check. An exclusion that matches no input file passes until
a matching file appears. If Nx cannot inspect a suspected loss, graph
creation fails. Remove the override or use a supported Nx version.

## Options that cargo does not use

Nx passes target defaults and command-line flags to matching tasks.
Rust tasks [ignore unknown options](configuration.mara.md#01M7A93PSWRTX4KDZVJ0ACW62Y)
and print a warning for each one.

```text
api:test: ignoring option `coverage`, passed on the command line. Remove it, or check its spelling.
api:test: ignoring option `passWithNoTests`, which the cargo executor does not know. It comes from the workspace's configuration: run `nx show target api:test --json` and look under `sourceMap` for the file and entry. If it is a `targetDefaults` entry in nx.json, add a `filter` to it or add an empty entry keyed by "@convesoft/nx-rust:cargo".
```

The same applies to options that a particular target does not accept.
For example, `test` runs on the host only and ignores `--targetTriple`.
Only `run` forwards arguments after `--`.

```text
api:test: ignoring option `targetTriple`, which this target does not take, passed on the command line. Remove it.
api:test: ignoring the positional arguments ["3000"] (option `_`), passed on the command line. Remove them.
```

The warning identifies command-line flags and arguments forwarded by
`params: "forward"`. Other options, including those from `options: "forward"`,
count as workspace configuration. See [Running binaries](#running-binaries)
to pass arguments to a binary. Test binaries accept no extra arguments.

To limit Jest options to JS projects, use a filter like this one if your
crates carry the `lang:rust` tag.

```json
{
  "targetDefaults": {
    "test": [
      {
        "filter": { "projects": ["!tag:lang:rust"] },
        "options": { "passWithNoTests": true }
      }
    ]
  }
}
```

You can also [add an empty executor entry](#target-defaults-that-reach-rust-targets).

Nx rejects a known option with a value of the wrong type, such as a number
for `profile`. In batch mode, the whole batch fails without naming the option.
Run a single task with `--batch=false` to identify it.

## Formatting

`nx format:check` and `nx format:write` run Prettier or oxfmt. Use `fmt-check`
and `fmt` for Rust sources.

```sh
nx format:check                            # JS, TS, Markdown, JSON
nx affected -t lint test build fmt-check   # plus rustfmt for the affected crates
nx affected -t fmt                         # rustfmt rewrites the affected crates
```

Both targets run rustfmt only on selected crates. Unlike `cargo fmt --all`,
they skip external path dependencies. They also skip excluded members such
as vendored crates. Neither passes `--locked` because `cargo fmt` rejects it.

If you use oxfmt, `nx format:write` also formats `Cargo.toml`.

## Requirements

---

<a id="01M78FHG7FQ71E32Q38CHFFHB0"></a>

### Infer targets from the shape of the crate

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-INFERRED-TARGETS                                            |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

The plugin infers each crate's targets from Cargo metadata. Only crates with
binaries get `run`. Only crates with benches get `bench`. Crates with
`publish = false` and cargo-hakari hack crates get no `nx-release-publish`.
[Nx merges these targets](artifacts.mara.md#a-crate-that-is-also-a-js-package)
with other targets in the same folder.

---

<a id="01M78FHG7FGDP772BSP1FSAYKN"></a>

### Declare no task dependencies between Rust crates

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-NO-RUST-TASK-DEPS                                            |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

The plugin adds no task dependencies for Cargo dependency edges. It uses
cache inputs to track changes across crates and leaves JS task ordering alone.

Cached crate tasks except `fmt-check` wait for the workspace's `lockfile` and,
under `hakari`, `hakari-check`. The latter waits for `lockfile`. A `test` task
waits for its own `build` if it can overwrite that build's executables.
Under `workspace-build`, every `test` waits for all such builds in the workspace.

---

<a id="01M78FHG7FV5M1E44R30RRAB5P"></a>

### Report target defaults that change Rust targets

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-TARGET-DEFAULT-GUARD                                         |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Graph creation fails if `targetDefaults` enables caching on an uncached Rust
target or removes inferred inputs, outputs, or task dependencies. Adding a
dependency on another project's tasks triggers a warning. The message names
the entry and target and explains how to narrow the entry. A list with `"..."`
preserves the inferred entries. Reject exclusions from defaults or other
plugins that remove files from the inferred hash plan or exclude declared
build artifacts. Respect deliberate overrides in the project's own files.
