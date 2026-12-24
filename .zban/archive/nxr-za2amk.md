---
title: A baseline collected with another NEXTEST_TEST_THREADS is still usable
status: done
type: bug
created_at: 2026-12-24T12:04:04Z
closed_at: 2026-12-24T12:14:51Z
---

Goal: a coverage baseline collected with fewer test threads than a later test run is used for selection, because the thread count changes neither the build nor which code a test runs.

Context: the baseline's context holds every variable with the prefix `NEXTEST_` (`contextVariablePrefixes` in `nx-rust/src/executors/baseline-context.ts`, and the runtime input in `nx-rust/src/graph/inputs.ts`). A run whose `NEXTEST_TEST_THREADS` differs from the collection's takes the full suite.

Measured in convesoft/mara on 2026-12-24 (mara-jc2nb8), @convesoft/nx-rust 1.0.0-rc.3, on a machine with 32 threads and 14 GB of memory:
- Collection at the default 32 test threads was stopped by systemd-oomd after 128 s (7.1 GB of memory and 24.8 GB of swap). With `NEXTEST_TEST_THREADS=8` it passed in 344 s.
- A test run without the variable then reported: "runs the full suite, because the baseline ... was collected in another context: the variable NEXTEST_TEST_THREADS and the output of the runtime input ...".
- With `NEXTEST_TEST_THREADS=8` the run used the baseline and took 185 to 189 s, against 81 to 87 s for the full suite at 32 threads.

So a repository that must cap threads to collect can only select at the same cap, which costs more than selection saves.

- [x] Decide which `NEXTEST_*` variables belong to the context. `NEXTEST_PROFILE` does, because a profile's filter changes which tests exist. Scheduling variables such as `NEXTEST_TEST_THREADS`, `NEXTEST_RETRIES` and `NEXTEST_FAIL_FAST` may not
- [x] Or give `coverage-baseline` its own option for test threads, so that the cap never enters the environment (not needed, rejected in `ADR-AFFECTED-BASELINE-CONTEXT`)
- [x] Check whether the same variables should leave the cache inputs of the `test` target, or only the baseline's context
- [x] A test collects at one thread count and selects at another

## Summary of Changes

- The baseline's context leaves out `NEXTEST_TEST_THREADS` and `NEXTEST_RETRIES`, both as variables and in the output of the plugin's own toolchain probe. Every other `NEXTEST_*` variable stays, `NEXTEST_PROFILE` among them. nextest reads no `NEXTEST_FAIL_FAST`, so it needs no exception.
- An `envInputs` or `runtimeInputs` entry that reads one of the two still puts it in the context.
- The cache inputs of `test` keep all `NEXTEST_*` variables, because retries and thread counts can change a result.
- A baseline whose record was written with one of the two set needs one new collection.
- Updated `ADR-AFFECTED-BASELINE-CONTEXT`, the CI page and the caching page.
- Filed nxr-hsds6e: cargo-affected builds after 0.4.1 select nothing in a nested workspace.

Checks: `pnpm nx run-many -t build lint`, `pnpm nx test nx-rust` with cargo-affected 0.4.1 and llvm-tools (1212 passed, 10 skipped), `pnpm nx format:check --all`, Mara schema and project validation, `zban check`. `affected-coverage.spec.ts` collects with four test threads and selects with the variable unset. CI on the pull request covers the end-to-end suite.
