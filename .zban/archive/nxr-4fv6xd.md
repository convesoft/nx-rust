---
title: Report every unit test that a missing tool or target leaves out
status: done
type: bug
discovered_from: nxr-frhp52
created_at: 2026-12-25T16:55:02Z
closed_at: 2026-12-25T16:55:09Z
---

## Goal

A unit test that needs a tool, toolchain or target skips visibly where that is missing, so that CI fails instead of losing the test.

## Context

`NX_RUST_FAIL_ON_SKIPPED_TESTS` makes CI fail on skipped tests. Six tests were declared inside an `if`, so without their requirement Jest never saw them. One of them, "run a non-host triple one crate per cargo command…" in `workspace-build.spec.ts`, needs the `x86_64-unknown-linux-musl` target. CI does not install it, so that test never ran there.

## Done when

- [x] No spec file declares a test inside an `if` on a tool, toolchain or target.
- [x] With `NX_RUST_FAIL_ON_SKIPPED_TESTS=true` and no musl target, the run fails and names the test for the other triple.
- [x] CI installs the musl target and passes with that test.
- [x] Specs no longer warn about skipped cases that do not exist.

## Summary of Changes

- The six tests, in `batch-runs`, `cache-keys`, `target-triples` and `workspace-build`, now sit in a `describe` that skips without their requirement. A syntax-tree search of all spec files found no other test declared inside an `if`. Four of them have a longer full name because of the new `describe`.
- The unit test action installs `x86_64-unknown-linux-musl`.
- `hakari-runs.spec.ts` and `release-unpublished.spec.ts` no longer warn about skipped cases that do not exist.

Checks: on a machine without the musl target, a run of `workspace-build`, `target-triples`, `release-unpublished` and `hakari-runs` with the switch failed and named the test for the other triple; the other 30 passed. `batch-runs` and `cache-keys`: 96 passed, 4 skipped, as Cargo 1.91.0 is not installed there. The test for the other triple itself runs only in CI on the pull request.

Review follow-up: the zsh case in `cargo-invocation.spec.ts` was filtered out of a table where zsh is missing, which was so in CI too. Each shell now skips visibly where it is missing, and the action installs zsh. `graph.spec.ts` still filters out the fixture `different-toolchains` without Cargo 1.91.0, but only outside CI: with `CI` set the case always runs, and fails without that toolchain.
