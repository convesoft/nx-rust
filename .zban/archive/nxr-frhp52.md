---
title: Fail CI when a unit test is skipped
status: done
type: task
created_at: 2026-12-25T16:13:38Z
closed_at: 2026-12-25T16:15:40Z
---

## Goal

CI fails when any unit test skips, so that a missing optional tool cannot reduce coverage unnoticed.

## Context

Several spec files in `nx-rust/test` choose `describe.skip` when a tool, toolchain or the compiled plugin is missing. `.github/actions/unit-tests/action.yml` installs all of them, so CI skips nothing today, but nothing checks that. Without the switch that CI sets, skips stay allowed. A move to Vitest is planned, so the detection of skipped tests stays apart from Jest's result shape.

## Done when

- [x] With `NX_RUST_FAIL_ON_SKIPPED_TESTS=true`, a run through `pnpm nx test` with a hidden tool fails and names each skipped test. Without it, the same run passes.
- [x] A run that skips nothing passes with the switch, also with `--shard`.
- [x] The switch is part of the Nx cache key: a pass stored without it is not replayed with it.
- [x] A run filtered with `-t` is not affected.
- [x] The unit test action sets the switch.
- [x] The end-to-end suite is covered if it can skip tests, or this issue says why not.
- [x] The docs on the CI tools mention the check.
- [x] CI on the pull request passes. It covers the full unit and end-to-end suites, which do not run locally because the shared machine is short of memory.

## Summary of Changes

- `nx-rust/jest.skipped-tests-reporter.cjs` fails the run and names each skipped test. `nx-rust/jest.config.cts` adds it only with `NX_RUST_FAIL_ON_SKIPPED_TESTS=true`, which the unit test action sets. It also fails on tests that a committed `.only` leaves out. It does not check a run with `--testNamePattern`, because Jest reports the tests that the filter leaves out as skipped too.
- `nx.json` makes the variable an input of `test`.
- `nx-rust/docs/verification.mara.md` mentions the check.
- The end-to-end suite is unchanged: its one spec file has no skip, `.only`, `.todo` or condition on a tool, and CI passed all 23 cases on both toolchains.

Checked through `pnpm nx test nx-rust` on `nextest-runs.spec.ts`:

- cargo-nextest off `PATH`, no switch: 11 skipped, exit 0. The same command again came from the Nx cache.
- The same with the switch, right after: ran anew, named the 11 tests, exit 1. Also exit 1 with `--shard=1/1`.
- The same with the switch and `--testNamePattern`: exit 0.
- cargo-nextest present, with the switch: 11 passed, exit 0. Three small spec files with `--shard=1/2` and the switch: exit 0.

`check` and `check:assumptions` pass. The full unit and end-to-end suites did not run locally. CI on the pull request covers them.

Limits: the check sees only tests that Jest reports as skipped, not a test body that returns early. Which optional tools are installed is not part of the `test` cache key, so a local pass can be replayed after a tool is removed. CI runs with `--skip-nx-cache`.
