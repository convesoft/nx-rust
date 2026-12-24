# Configuration

Most repositories need no configuration. Set crate and workspace options in
`Cargo.toml`. Set repository defaults in the plugin entry in `nx.json`.

| Where                                                        | Scope                          | Typical use                                                            |
| ------------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------------------- |
| `[package.metadata.nx]` in a crate's `Cargo.toml`            | One crate                      | Project name, tags, options of a target, extra targets, artifacts      |
| `[workspace.metadata.nx]` in the workspace root `Cargo.toml` | Every member of that workspace | Default tags, test runner, affected tests, a name prefix               |
| `[workspace.metadata.nx.project]` in the same file           | The workspace project          | Its name, tags and targets                                             |
| The plugin's entry in `nx.json`                              | The repository                 | Target names and locked mode in `options`, excluded paths in `exclude` |

Crate values override workspace defaults, which override plugin options.
Tags, `implicitDependencies`, `fileInputs`, `envInputs` and `runtimeInputs`
combine across the [levels that accept them](#all-settings).

Nx then applies `targetDefaults` in `nx.json`, followed by `project.json`
or `package.json` in the project folder. A default for `test` can replace
the crate's `features`. Use a [filter](targets.mara.md#target-defaults-that-reach-rust-targets)
to restrict the default to other projects.

## Per crate

Use the same structure as the `nx` property in `package.json`.

```toml
# rust/crates/api/Cargo.toml
[package]
name = "api"

[package.metadata.nx]
name = "backend-api" # Nx project name; Cargo still sees "api"
tags = ["scope:backend"]
fileInputs = ["../../../proto/**/*.proto"] # files outside the crate that it reads

[package.metadata.nx.targets.test.options]
features = ["integration"] # option of the inferred "test" target

[package.metadata.nx.targets.migrate]
command = "cargo run -p api --bin migrate" # an extra target
```

Resolve [fileInputs](caching.mara.md#files-outside-the-crate) relative to
the manifest that declares them.

In a mixed project, [Nx project names](workspaces.mara.md#project-names)
from `package.json` or `project.json` override `name`. A script or target
with the same name replaces the Rust target and its settings unless
[Nx merges them](artifacts.mara.md#things-to-know).
[Other plugins](targets.mara.md#other-plugins-that-reach-rust-targets)
can add inputs, outputs and dependencies. To narrow them, edit the crate's
`project.json`.

A misspelled option such as `feature` under `options` or `configurations`
fails graph creation. The error names the manifest, target and key.
The same rule applies to workspace settings. Unknown options from Nx
configuration or the command line instead produce a
[warning](targets.mara.md#options-that-cargo-does-not-use).

### Changing an inferred target

Nx merges options one by one. A list replaces the inferred values unless
you include `"..."` to keep them in place. For `inputs` on an inferred
target, `"..."` is required.

```toml
[package.metadata.nx.targets.test]
inputs = [
  "...", # keep the inferred inputs
  { env = "DATABASE_URL" }, # add a variable for this target
  { runtime = "tar --version" }, # and the version of a program it runs
  "!{projectRoot}/docs/**", # and leave the docs folder out
]
```

Without `"..."`, the key would lose the toolchain, environment and dependency
files. The graph also fails if you change the executor or set a `command`
on an inferred target. Add a separate target such as `migrate` instead.
Nx applies `targetDefaults` to extra targets too. The plugin does not
check those defaults. Use `"..."` to keep the entries of a list.

Exclude files only if the target never reads them. If a test or macro still
reads `docs`, Nx can restore a stale result. The
[build input check](caching.mara.md#files-outside-the-crate) catches some
excluded reads. It covers only `build` and only reads that Cargo records
for the crate's library or binaries through include macros or a build
script's `rerun-if-changed`. It misses files a procedural macro opens directly.

In the example, changes to `DATABASE_URL` or the reported `tar` version
invalidate only this crate's `test`. If a build script or macro uses them,
set [envInputs or runtimeInputs](caching.mara.md#what-is-in-a-cache-key).
These affect every cached target of the crate and its dependents.

Use `implicitDependencies` to add edges that Cargo cannot infer, such as
a JS project whose output a test reads. An entry starting with `!` fails
graph creation.

```toml
[package.metadata.nx]
implicitDependencies = ["web"]
```

## Per workspace

```toml
# rust/Cargo.toml
[workspace]
members = ["crates/*"]

[workspace.metadata.nx]
tags = ["lang:rust"]
namePrefix = "rust-" # members become "rust-api", "rust-core"
testRunner = "nextest"
affectedTests = true

[workspace.metadata.nx.project]
name = "rust-tools" # the workspace project, "rust" by default
tags = ["scope:tooling"]
```

Set `name`, `tags` and `targets` for the
[workspace project](workspaces.mara.md#workspace-level-tasks) in
`[workspace.metadata.nx.project]`. It inherits workspace tags. Targets in
`[workspace.metadata.nx.targets]` apply only to members. Defaults for
inferred targets such as `bench` apply only where that target exists.

If the root manifest also defines a crate, configure the workspace project
in `[package.metadata.nx]` instead. That crate takes the same
[name prefix](workspaces.mara.md#project-names) as other members.
A separate workspace project gets no prefix. Include any separator in
`namePrefix`. An explicit crate `name` overrides the prefix.

A standalone crate can set both `[workspace.metadata.nx]` and
`[package.metadata.nx]` in its manifest.

## Target names

The same Nx command covers Rust and JS projects.

```sh
nx affected -t lint test build
```

`lint` runs Clippy. Use [fmt and fmt-check](targets.mara.md#formatting)
for rustfmt because `nx format` cannot run it. To rename a target,
set `targetNames` in the plugin options.

```json
{
  "plugins": [
    {
      "plugin": "@convesoft/nx-rust",
      "options": {
        "targetNames": { "lint": "clippy" }
      }
    }
  ]
}
```

Use a [default target name](targets.mara.md) as the key. For example,
`bench` works even without benchmarks. Both an unknown key such as
`{ "clippy": "lint" }` and a collision such as `{ "test": "build" }` fail
graph creation. [Nx release](release.mara.md) requires the fixed name
`nx-release-publish`. Use the new names in `Cargo.toml` target tables.

## Options of targets

Set options under `targets.<name>.options` in a crate or workspace table,
or pass them on the command line.

| Option                                                                                                                | Cargo flag                                                         | Targets                                                                                                     | Default               |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------- |
| `features`                                                                                                            | `--features`                                                       | `build`, `check`, `lint`, `test`, `bench`, `run`, `napi-build`, `wasm-build`, `doc` and `coverage-baseline` | none                  |
| `allFeatures`                                                                                                         | `--all-features`                                                   | the same                                                                                                    | `false`               |
| `noDefaultFeatures`                                                                                                   | `--no-default-features`                                            | the same                                                                                                    | `false`               |
| `profile`                                                                                                             | `--profile`; `--cargo-profile` for nextest                         | the same                                                                                                    | Cargo's default       |
| `targetTriple`                                                                                                        | `--target`                                                         | the same, apart from `test`, `napi-build`, `wasm-build` and `coverage-baseline`                             | Cargo's default       |
| `allTargets`                                                                                                          | `--all-targets`                                                    | `check`, `lint`                                                                                             | `true`                |
| `noDeps`                                                                                                              | `--no-deps`                                                        | `doc`, on the workspace project                                                                             | `true`                |
| `bin`                                                                                                                 | `--bin`                                                            | `run`                                                                                                       | Cargo's choice        |
| `args`                                                                                                                | the binary's arguments, after `--`                                 | `run`                                                                                                       | none                  |
| `test`                                                                                                                | `--test`, for nextest too                                          | `test` ([Testing](testing.mara.md#one-test-target))                                                         | none: the whole suite |
| `affectedTests`                                                                                                       | none                                                               | `test`                                                                                                      | the workspace's       |
| `wasmTarget`                                                                                                          | `--target` of the `wasm-bindgen` CLI: `bundler`, `web` or `nodejs` | `wasm-build`                                                                                                | `bundler`             |
| `fullCollectThreshold`, `fullCollect`, `diffOnly`, `separateBuildDir`, `executableCoverage`, `skipDependencyCoverage` | none                                                               | `coverage-baseline` ([Continuous integration](ci.mara.md#the-coverage-baseline))                            | 100, off              |

```toml
# rust/crates/bench-heavy/Cargo.toml: benches that need nightly
[package.metadata.nx.targets.check.options]
allTargets = false

[package.metadata.nx.targets.lint.options]
allTargets = false
```

```sh
nx run api:run --bin=migrate        # one of several binaries
nx build api --profile=release
```

`profile` always names a Cargo profile. With `testRunner = "nextest"`, the
plugin passes it to nextest as `--cargo-profile`, because nextest's own
`--profile` selects a profile of `.config/nextest.toml`, and to the doctest step
as `--profile`.

`affectedTests = true` on a crate whose workspace does not use selection is an
error: in a `Cargo.toml` it stops graph creation, and as `--affectedTests=true`
on the command line it fails the task before cargo runs.

The triple is `targetTriple`, not `target`, because `nx run-many -t` and
`--target` already mean the Nx target. In v1 tests run on the host triple only.
`affectedTests` is described under [Testing](testing.mara.md#affected-tests).

## Excluding crates

To keep crates that are checked in from becoming projects, such as generated
ones, list their manifests under `exclude` on the plugin's entry. This is Nx's
own filter for plugin entries, so it sits beside `options`, not inside:

```json
{
  "plugins": [
    {
      "plugin": "@convesoft/nx-rust",
      "exclude": ["generated/**/*"]
    }
  ]
}
```

The crates that `cargo vendor` writes need no entry here: the plugin skips
them by itself ([Workspaces](workspaces.mara.md#how-workspaces-are-found)).

## All settings

| Setting                       | Plugin options | Workspace table | Crate's table | Described under                                                                                      |
| ----------------------------- | -------------- | --------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `targetNames`                 | yes            |                 |               | [Target names](#target-names)                                                                        |
| `locked`                      | yes            |                 |               | [Caching](caching.mara.md#where-cargo-runs)                                                          |
| `testRunner`, `affectedTests` | yes            | yes             |               | [Testing](testing.mara.md#options)                                                                   |
| `featureUnification`          | yes            | yes             |               | [Batching and features](execution.mara.md#feature-unification)                                       |
| `namePrefix`                  |                | yes             |               | [Per workspace](#per-workspace)                                                                      |
| `name`, `artifacts`           |                |                 | yes           | [Per crate](#per-crate), [napi and wasm artifacts](artifacts.mara.md#which-crates-get-these-targets) |
| `tags`, `targets`             |                | yes             | yes           | [Per crate](#per-crate)                                                                              |
| `implicitDependencies`        |                | yes             | yes           | [Changing an inferred target](#changing-an-inferred-target)                                          |
| `fileInputs`                  |                | yes             | yes           | [Caching](caching.mara.md#files-outside-the-crate)                                                   |
| `envInputs`, `runtimeInputs`  | yes            | yes             | yes           | [Caching](caching.mara.md#what-is-in-a-cache-key)                                                    |

The workspace's `project` table accepts `name`, `tags` and `targets`.
Unknown or misplaced keys, such as `testrunner` or a crate-level
`namePrefix`, fail graph creation. The error names the file and key.

Use multiple plugin entries in `nx.json` for workspaces with different
options. Each workspace must belong to a single entry. If one entry sees
the root and another sees a member, the graph fails and names both entries.
Use `include` and `exclude` to separate them.

```json
{
  "plugins": [
    { "plugin": "@convesoft/nx-rust", "exclude": ["rust/**"] },
    {
      "plugin": "@convesoft/nx-rust",
      "include": ["rust/**"],
      "options": { "testRunner": "nextest" }
    }
  ]
}
```

For one run, set [NX_RUST_TEST_MODE](testing.mara.md) to choose the test
mode or [NX_RUST_LOCKED](ci.mara.md) to override `locked`. To try a newer
Nx major, see [NX_RUST_ALLOW_UNSUPPORTED_NX](setup.mara.md).

## Requirements

---

<a id="01M78FHG7FJ4E8DDDAMXCG8AKF"></a>

### Override inferred configuration in Cargo manifests

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-METADATA-OVERRIDES                                          |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Read project names, tags and target overrides from Cargo manifests. Crate settings override workspace defaults. Combine tags, implicit dependencies and declared file, environment and runtime inputs. A virtual workspace can configure its own project separately. Nx project files take precedence for names and conflicting targets.

---

<a id="01M78FHG7FP3Z0DWAES110WHYT"></a>

### Use Nx target names by default and allow renaming

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-TARGET-NAMES                                                |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Use Nx conventions for shared targets such as `lint`, `test` and `build`. Allow renaming through `targetNames`, except for `nx-release-publish`. Reject unknown keys and name collisions.

---

<a id="01M7A93PSWRTX4KDZVJ0ACW62Y"></a>

### Run with a warning when a task gets an option the executor does not know

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-UNKNOWN-OPTIONS                                              |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

Ignore unsupported options from Nx configuration or the command line. Warn once per option in the task output. Name the task and option, identify definite command-line overrides and otherwise show how to inspect configuration. Pass arguments after `--` to the `run` binary.

---

<a id="01M7A93PSWEY0RVZ0WCQM20EFG"></a>

### Reject target options in Cargo metadata that the executor does not know

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-UNKNOWN-METADATA-OPTIONS                                     |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

For nx-rust executors, reject unknown options and user-supplied `pluginVersion` and `junitFolder` in Cargo metadata, and these two also in the Nx configuration. Also reject options the inferred target does not take. Fail graph creation and name the manifest, target, configuration if present, and key.
