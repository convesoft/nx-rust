# What nx-rust is

`@convesoft/nx-rust` is an Nx plugin that makes Cargo workspaces first-class Nx
projects while Cargo stays the build tool.

> **Status:** milestones 0.1 to 0.5 are implemented on `main`, and 1.0 release
> candidates are published on npm under the `next` dist-tag
> (`nx add @convesoft/nx-rust@next`). What is left of v1 is real-repository
> validation, as the [roadmap](#roadmap) shows.

Use Nx to select, schedule, and cache work across Rust and JS projects. Cargo
still builds your crates. The plugin reads your Cargo workspaces without a
`project.json` per crate. Run `nx affected -t lint test build` to check both
languages in one pipeline.

## Principles

| Principle                                    | What it means                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Cargo is the source of truth                 | Projects, targets and dependencies come from `cargo metadata`.                                      |
| Nx decides what runs and what is cached      | Cargo builds, in as few invocations as possible.                                                    |
| Cargo owns its build directory               | Nx caches task results and final artifacts only.                                                    |
| Cargo behaves as it would without the plugin | Same directories, same default flags, no generated files inside crates apart from artifact outputs. |
| Overrides live in `Cargo.toml`               | `[package.metadata.nx]` per crate, `[workspace.metadata.nx]` for workspace defaults.                |
| Cache correctness over cache ambition        | Running more than a cache key promises is fine. Running less is not.                                |
| v1 targets a single machine                  | Rust tasks are not spread across CI agents.                                                         |

## What v1 includes

- Any number of Cargo workspaces and standalone crates, anywhere in the
  repository, as Nx projects with a full dependency graph:
  [Workspaces and projects](workspaces.mara.md).
- Overrides in `Cargo.toml` and a few plugin options:
  [Configuration](configuration.mara.md).
- Inferred `build`, `check`, `lint`, `test`, `fmt-check`, `fmt`, `bench` and
  `run` targets for each crate, and `doc`, `audit`, `deny` and `update` for each
  Cargo workspace: [Targets](targets.mara.md).
- Cache keys and outputs that keep Cargo's build directory out of the Nx cache:
  [Caching](caching.mara.md).
- A few cargo commands per group of tasks instead of one per crate, with
  features resolved the same way on every run:
  [Batching and features](execution.mara.md).
- `cargo test` or nextest, and optional selection of affected tests:
  [Testing](testing.mara.md).
- Node addons and wasm packages as targets that JS projects depend on:
  [napi and wasm artifacts](artifacts.mara.md).
- Versioning and publishing crates with Nx release: [Releasing](release.mara.md).
- An `init` generator, crate generators and clear error messages:
  [Setup and compatibility](setup.mara.md).

## Roadmap

The [milestone issues](https://github.com/convesoft/nx-rust/tree/main/.zban) track work on `main`. Release candidates
ship under [the npm next tag](decisions.mara.md#01M7D7W01MEC0ER974G0K2G8M1).

| Milestone | Status | Contents                                                                                                |
| --------- | ------ | ------------------------------------------------------------------------------------------------------- |
| 0.1       | Done   | Project graph, inferred targets and caching, with one cargo call per task. `init` and crate generators. |
| 0.2       | Done   | Batching and feature unification.                                                                       |
| 0.3       | Done   | nextest, affected tests and the coverage baseline.                                                      |
| 0.4       | Done   | napi and wasm artifacts.                                                                                |
| 0.5       | Done   | Releasing with Nx release.                                                                              |
| 1.0       | Open   | Validate the plugin in real repositories and review [remaining risks](decisions.mara.md#risks).         |

## What nx-rust deliberately does not do

- It does not install toolchains or tools. rustup, nextest, cargo-affected,
  cargo-hakari and the `wasm-bindgen` CLI stay your job; the plugin says clearly
  what is missing. Every machine that runs `nx` in the repository needs cargo.
- It does not build hermetically. There is no sandbox and no remote execution;
  the plugin trusts Cargo and a declared set of inputs.
- It does not store or restore Cargo's intermediate files.
- It does not need or generate a `project.json` per crate.
- It does not edit `Cargo.toml`, `Cargo.lock` or `.cargo/config.toml`, except
  in generators, in release, and in tasks you run to change them.
- v1 does not run on Windows hosts.
- v1 does not cross-compile Node addons, run wasm tests, publish npm packages,
  run tests for other target triples, migrate a repository from
  `@monodon/rust`, format Rust through `nx format`, or spread Rust tasks across
  CI agents.

The reasons are recorded in [ADR-V1-SCOPE](decisions.mara.md#01M78FHG7FTPVXE53KP8PW9NR7) and [ADR-SINGLE-MACHINE](decisions.mara.md#01M78FHG7FYYRPH4D9BRH2Y94M).

## Goals

---

<a id="01M78FHG7FRG7B5PSZD2NZ1ZAZ"></a>

### Keep Cargo the build tool and the source of truth

| Type   | Goal              |
| ------ | ----------------- |
| ID     | GOAL-CARGO-NATIVE |
| Status | Accepted          |

Cargo owns crate definitions and builds. Developers can switch between Nx, plain Cargo, and rust-analyzer without maintaining a second project description.

---

<a id="01M78FHG7F29A0KR2HCWPTFFZ1"></a>

### Treat Rust and JS as one monorepo

| Type   | Goal              |
| ------ | ----------------- |
| ID     | GOAL-ONE-MONOREPO |
| Status | Accepted          |

One Nx graph lets teams select affected projects across language boundaries and build the Rust artifacts their JS projects consume.

---

<a id="01M78FHG7F44E8BAFK3ZZJRQT7"></a>

### Never restore a wrong result

| Type   | Goal               |
| ------ | ------------------ |
| ID     | GOAL-TRUSTED-CACHE |
| Status | Accepted           |

A cache hit must give the result of running the task now. When inputs or test selection are uncertain, run more work.

---

<a id="01M78FHG7FME1CA6KC45BJAH4E"></a>

### Do as little Rust work as correctness allows

| Type   | Goal               |
| ------ | ------------------ |
| ID     | GOAL-FAST-FEEDBACK |
| Status | Accepted           |

Keep feedback proportional to the change. Share compilation across crates and skip work only when the result remains valid.
