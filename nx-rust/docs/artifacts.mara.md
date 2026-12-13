# napi and wasm artifacts

Use an artifact target when a JS project needs a Rust crate as a Node addon
or a wasm package. Both targets accept `profile`, `features`, `allFeatures`,
and `noDefaultFeatures`.

| Target       | Produces                                          | Platform                 |
| ------------ | ------------------------------------------------- | ------------------------ |
| `build`      | Native binaries and libraries                     | Host or selected triple  |
| `napi-build` | A `.node` file, JS loader, and type definitions   | Host only                |
| `wasm-build` | A `.wasm` file, JS bindings, and type definitions | `wasm32-unknown-unknown` |

```sh
nx wasm-build image-codec
nx build web          # builds image-codec's wasm package first, if needed
```

## Which crates get these targets

A library with `crate-type = ["cdylib"]` gets `napi-build` for a direct
dependency on `napi` and `wasm-build` for one on `wasm-bindgen`. To override
inference, set [`artifacts`](configuration.mara.md#all-settings) in the crate's
`Cargo.toml`.

```toml
[package.metadata.nx]
artifacts = ["wasm"] # or [] for none
```

## Depending on an artifact from JS

Add the artifact target to `dependsOn` and its output files to `inputs`.

```json
{
  "name": "web",
  "targets": {
    "build": {
      "dependsOn": [{ "projects": ["image-codec"], "target": "wasm-build" }],
      "inputs": ["default", "^default", { "dependentTasksOutputFiles": "**/*" }]
    }
  }
}
```

The dependency builds the artifact first. `dependentTasksOutputFiles`
includes its files in the cache key for `web`. Source inputs alone can miss
a new artifact after a change to `Cargo.lock`, the toolchain, `RUSTFLAGS`,
or the tool versions.

For `nx affected`, declare the crate's package as a dependency of `web`.
If the crate has no `package.json`, add its project to the
`implicitDependencies` of `web`. A separate [`^build`](targets.mara.md#no-build-between-crates)
also runs the crate's native build or whatever replaced it.

## A crate that is also a JS package

When a JS workspace package shares its folder with a crate, Nx creates one
project. A JS dependency such as `"workspace:*"` gives the consumer a project
graph edge. Changes to the crate or its dependencies reach the consumer
through `nx affected`.

- Nx takes the [project name](workspaces.mara.md#project-names) from
  `project.json`, then `nx.name` or `name` in `package.json`.
- A script or explicit target with its own executor replaces a Rust target
  of the same name without a warning. A target that only sets `inputs`
  changes the inferred target. A consumer's `^build` runs the resulting
  `build`, including any `^build` dependencies of its own.
- Later plugins in `nx.json` take precedence. If another plugin replaces
  Rust targets, move nx-rust after it or use `exclude` on the other plugin.
- Generated files can invalidate the package's own scripts. To avoid a
  rerun, exclude the addon, `index.js`, and `index.d.ts` from their inputs.

The napi-rs template includes `build` and `test` scripts. To keep Cargo's
targets, list only the scripts you want as targets in `nx.includedScripts`.

```json
{
  "name": "@acme/native",
  "scripts": { "build": "napi build --platform", "artifacts": "napi artifacts" },
  "nx": { "includedScripts": ["artifacts"] }
}
```

At the workspace root, keep the plugin's `lockfile` and, under Hakari,
`hakari-check` targets. If a script or another target replaces either
executor, Nx stops while building the project graph. Cached tasks need
the lockfile digests and the Hakari drift check before Nx can reuse a result.
To keep a script named `lockfile`, rename the inferred target in `nx.json`.
Use the same setting for `hakari-check` if needed.

```json
{ "plugin": "@convesoft/nx-rust", "options": { "targetNames": { "lockfile": "cargo-lockfile" } } }
```

## Why separate target names

Nx's `dependsOn` can name a target but cannot select its configuration.
Separate targets let you build native and wasm packages in one invocation.
`nx run-many -t wasm-build` skips crates without wasm support. In contrast,
`nx run-many -t build -c wasm` would run the native build for any crate
without that configuration.

## How an artifact is built

Cargo [batches compatible builds](execution.mara.md). A non-host triple
forms its own group and builds only the selected crates. Nx caches the
finished package outside Cargo's build directories.

- `napi-build` writes the files you would get from `napi build --platform`
  into the crate folder. On Linux x86-64 these can include
  `my-addon.linux-x64-gnu.node`, `index.js`, and `index.d.ts`.
- `wasm-build` builds only the library and runs `wasm-bindgen`. It empties
  the crate's `pkg` folder before writing files such as `image_codec.js`,
  `image_codec.d.ts`, and `image_codec_bg.wasm`. Keep other files outside
  `pkg`. Point `main` or `exports` in `package.json` at `pkg/image_codec.js`.

## Things to know

### wasm

Install the target and the `wasm-bindgen` CLI for the workspace's toolchain.
Make the CLI available on `PATH`. Its version must match the `wasm-bindgen`
crate in `Cargo.lock`. The task checks the version before compiling and
reports the required version.

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version <version>
nx wasm-build image-codec --wasmTarget=web
```

`wasmTarget` controls the JS bindings. It defaults to `bundler` for tools
such as webpack. Choose `web` for a browser without a bundler or `nodejs`
for Node. The target does not accept `targetTriple`.

### Node addons

Use [napi-rs](https://napi.rs) 3 with `napi-derive` 3. Add `@napi-rs/cli`
3.4.0 or later in the 3.x series to the crate's or repository's
`devDependencies`. Node must resolve it from the crate folder.

- Set `binaryName`, `dtsHeader`, and other `napi` settings in the crate's
  `package.json`. The target does not support a separate napi config file
  or CLI flags for output names, directories, or ES modules.
- Use `"profile": "release"` in the target options for a release build.
  The `all-features` configuration works as for `build`. The target rejects
  a non-host triple in Cargo configuration or `CARGO_BUILD_TARGET`. It has
  no `targetTriple` option.
- The addon and each dependency that uses `napi-derive` need a build script
  that calls `napi_build::setup()` and at least one `#[napi]` item. Otherwise
  the task cannot verify the type definitions and names the failing crate.
- Give each addon a distinct `[lib] name`. If two libraries write the same
  file, both tasks fail.
- Switching between `nx napi-build` and `cargo build`, `nx build`, or
  rust-analyzer checks recompiles the napi crates and their dependents.
  Other crates can reuse the previous build.

### Cache and support limits

Tool versions and target triples affect the cache key. The plugin excludes
the generated addon, JS files, type definitions, and wasm `pkg` folder
from its own inputs and consumers' `^default` inputs. The package's own
scripts still read those files by default.

v1 excludes cross-compilation of Node addons, wasm tests, and npm publishing.

## Requirements

---

<a id="01M78FHG7FP44K4K3TDR87ZFQS"></a>

### Build Node addons and wasm packages as named targets

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-ARTIFACT-TARGETS                                            |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Only crates that produce a Node addon or wasm package get the corresponding
target. The crate's explicit artifact list overrides manifest inference.
A JS target can depend on `napi-build` for a host addon with JS and type
definitions, or `wasm-build` for a wasm package with JS bindings.

---

<a id="01M78FHG7FWCZAQ21ZSKRABR4B"></a>

### Cache artifacts on everything that shapes them

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-ARTIFACT-CACHE                                               |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Artifact cache keys include the target triple and post-processing tool
versions. Generated files in the source tree are outputs and stay out of
the plugin's inputs. Nx never restores an addon built for another platform.

---

<a id="01M78FHG7FJ88KAM4MK9SZ4FZH"></a>

### Describe a folder with Cargo.toml and package.json as one project

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-MIXED-PROJECTS                                              |
| Status         | Draft                                                           |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

A Cargo crate or workspace and a JS project in the same folder form one Nx
project under the name Nx reads from `project.json` or `package.json`.
Scripts, explicit targets, and later plugins can replace or extend inferred
targets without a rename or a name conflict warning, with two exceptions.

The workspace's `lockfile` and, under Hakari, `hakari-check` must keep the
plugin's executor under their configured names. If another executor replaces
either one, graph creation fails before Nx runs tasks or restores results.
The error names the target and the replacement executor and explains how to
rename the inferred target with `targetNames`.

Changes to the crate or its dependencies reach JS consumers through
`nx affected` and `^` inputs. A consumer's `^build` runs the merged project's
`build`. The plugin leaves the consumer's task dependencies unchanged.
