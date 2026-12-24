---
title: Let the coverage collection leave registry and git dependencies uninstrumented
status: done
type: feature
related:
  - nxr-fx8mkg
created_at: 2026-12-24T12:41:50Z
closed_at: 2026-12-24T12:43:57Z
---

Goal: an option on `coverage-baseline`, off by default, that keeps `-C instrument-coverage` away from dependencies whose coverage cargo-affected discards, so that a collection needs far less time, memory and disk.

Context: cargo-affected adds the flag to `RUSTFLAGS`, so every dependency is instrumented. It then drops files under `/rustc/`, `/.cargo/` and `/target/` from its function map (`src/collect.rs` at upstream commit c21ef98). Requested with nxr-fx8mkg and nxr-za2amk.

Measured in convesoft/mara on 2026-12-24 (mara-jc2nb8) with a `RUSTC_WRAPPER` that removes the flag outside the workspace root, 1,052 tests, 32 threads, 14 GB of memory:
- At 8 test threads the tests took 168 s instead of 324 to 326 s, and 17 instead of 60 minutes of CPU time.
- At 32 test threads they took 63 s. With every crate instrumented, systemd-oomd stopped the run after 128 s.
- Four one-line edits selected the same tests from both baselines.

- [x] The option strips the flag for registry and git dependencies only. Workspace members and `path` dependencies, also those outside the workspace, stay instrumented
- [x] A `RUSTC_WRAPPER` or `build.rustc-wrapper` that the repository sets keeps running, or the target refuses with a message
- [x] The wrapper that the plugin sets does not enter the baseline's context, and a change of the option collects everything
- [x] Both settings have build directories of their own, because Cargo does not track the wrapper
- [x] A test collects with the option through the real cargo-affected and selects the same tests

## Summary of Changes

- New option `skipDependencyCoverage` on `coverage-baseline`. For the collection only, the plugin sets a `RUSTC_WRAPPER` that takes `-C instrument-coverage` from the registry and git crates that `cargo metadata` resolves, with the features of the collection, apart from vendored ones and those that depend on a vendored or local crate, as through `[patch]`. The request was to take it from every crate outside the workspace. The narrower rule keeps `path` dependencies outside the workspace selecting tests.
- A wrapper named by `RUSTC_WRAPPER`, `CARGO_BUILD_RUSTC_WRAPPER` or `build.rustc-wrapper` runs behind it. The target refuses where Cargo versions disagree on the wrapper or a configuration file cannot be read.
- The record holds the option and not the wrapper. A change of the option collects everything, and the build uses `target/affected/build-local`.
- Updated `ADR-AFFECTED-BASELINE-CONTEXT`, the CI and configuration pages.

Checks: `pnpm nx run-many -t build lint test` with cargo-affected 0.4.1 and llvm-tools, `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e`, Mara schema and project validation, `zban check`. The real-tool test passed with 0.4.1 and c21ef98: a git dependency is built without instrumentation and the same tests are selected. The time and memory savings were measured in Mara with a similar wrapper, not with this option.
