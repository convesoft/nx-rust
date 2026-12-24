---
title: Let coverage select the tests of a crate whose binary tests can start
status: done
type: feature
created_at: 2026-12-24T12:03:57Z
closed_at: 2026-12-24T12:20:20Z
---

Goal: where the baseline holds the coverage of the executables that tests start, a change to a binary crate's input runs only the tests that cargo-affected selected, not every integration test of that crate and every test of the crates that can start its binary.

Context: `ADR-AFFECTED-TESTS-WIDENING` widens the selection for programs that tests can spawn (`nx-rust/src/executors/affected.ts`, the loop over `binaries`). It was written when cargo-affected could not follow a child process. max-sixty/cargo-affected#183 (merged 2026-12-03, unreleased; in upstream commit c21ef98) gives a workspace `[[bin]]` that a test runs through `CARGO_BIN_EXE_*` the test's `LLVM_PROFILE_FILE` and stores its functions under the test.

Measured in convesoft/mara on 2026-12-24 (mara-jc2nb8), cargo-affected at c21ef98, @convesoft/nx-rust 1.0.0-rc.3, a baseline of 1,046 tests:
- `cargo affected status` for a one-line edit in `crates/mara/src/cli/convert.rs` selects 35 tests; in `crates/mara-engine/src/relink.rs` 40.
- `nx affected -t test` for the same edits starts 691 tests of `mara`: "35 tests of mara that cargo-affected selected ..., and every integration test of mara, because crates/mara/src/cli/convert.rs changed, which is an input of mara, whose integration tests can start its binary". It also runs all tests of `docs-checks`, `mara-in-process`, `mara-node` and `mara-wasm`, "whose binary its tests can start".

Limits that the design must keep in mind, from cargo-affected's README at that commit: a child reports coverage only if it is instrumented, keeps `LLVM_PROFILE_FILE` in its environment and exits normally. A child started with `env_clear()` or killed by a signal contributes nothing. cargo-affected reports a test whose profile it could not read as new and selects it on every run. A crate other than the binary's own gets coverage only where its tests start a binary that the collection built.

- [x] Decide how a repository states that its baseline follows started executables: an option, or a fact that nx-rust reads from the baseline or from cargo-affected's version
- [x] With it, a binary crate's integration tests run by coverage, and the widening stays for a baseline that lacks it
- [x] Decide the same for the other crates whose tests can start the binary
- [x] Update `ADR-AFFECTED-TESTS-WIDENING` and the affected-tests page, with a test on a fixture whose test starts a binary

## Summary of Changes

- New option `executableCoverage` on `coverage-baseline`. A repository states with it that started workspace binaries are instrumented, keep `LLVM_PROFILE_FILE` and exit normally.
- After the collection the plugin looks in the baseline for the crate root of each binary under a test that started it, and records the crates whose every binary it finds in `nx-rust-context.json`. A root that another target shares proves nothing. cargo-affected's version cannot tell: builds with and without max-sixty/cargo-affected#183 both report 0.4.1.
- For a recorded crate, a changed file that coverage narrows no longer adds the binary's integration tests or the tests of other crates that can start it. Every other change, and every crate that is not recorded, widens as before.
- The recorded crates are part of the test mode in the cache key.
- Only crates that link the binary's crate through normal or dev dependencies narrow.
- Turning the option on, or another cargo-affected executable, collects everything once. `--diff` keeps only crates that the previous record already named.
- A crate whose tests break the rules opts out with `affectedTests = false`.
- Updated `ADR-AFFECTED-TESTS-WIDENING`, the CI, testing and configuration pages.

Checks: `pnpm nx run-many -t build lint`, `pnpm nx test nx-rust` with cargo-affected 0.4.1 and llvm-tools (1213 passed, 10 skipped), `pnpm nx format:check --all`, Mara schema and project validation, `zban check`. The real-tool test also passed with cargo-affected at c21ef98: a change to a function that only the binary calls selects 1 test, where 0.4.1 keeps running every test that can start the binary. CI has only 0.4.1. CI on the pull request covers the end-to-end suite.
