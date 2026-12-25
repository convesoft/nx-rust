---
title: Split affected-coverage.spec.ts so that it no longer sets the length of its CI shard
status: done
type: task
created_at: 2026-12-25T17:49:32Z
closed_at: 2026-12-25T17:53:20Z
---

## Goal

Shorten the slowest unit-test shard in CI without losing a test.

## Context

A spec file is the unit of sharding. `nx-rust/test/affected-coverage.spec.ts` (15 tests) took 220 s in the CI run for 99f119b (run 51822889822) and 199 s in the run for 0cef85c (run 51823640557), and set the length of its shard both times. The other shards took 104 to 149 s.

In the first run the tests themselves took 217 s. Everything else in the file, including the one shared collection in `beforeAll`, took under 3 s. The time is real Nx, cargo-affected and Cargo runs in each test, so repeating the setup is cheap.

## Tasks

- [x] Split the file into three spec files balanced by CI time, with names of tests, assertions, skip conditions and `@mara verifies` markers unchanged
- [x] Move the shared fixture to `nx-rust/test/harness`
- [x] Update `heaviest` in `nx-rust/vitest.sequencer.mts`

## Done when

- [x] `vitest list` shows the same cases before and after
- [x] `test-changes` and `verification-changes` show no lost test or contract link
- [x] The three spec files pass without skips, and `check` and `check:assumptions` pass

## Summary of Changes

- The 15 tests of `affected-coverage.spec.ts` now run from three spec files. `affected-coverage.spec.ts` keeps seven, `affected-coverage-baseline.spec.ts` has the four on context and kept baselines, and `affected-coverage-scope.spec.ts` has the four on executables and full collections. The last describe group alone took 124 s, so it is divided between the two new files under the same title.
- Expected time per file, summed from the times per test in CI runs 51822889822 and 51823640557: 76 and 69 s, 66 and 60 s, 79 and 70 s.
- `CollectedFixture`, `realEnv`, `fullSuite` and the skip condition moved unchanged to `nx-rust/test/harness/collected-fixture.ts`. The harness index leaves the module out, because importing it starts the tools to look for them.
- `heaviest` lists the three files after `napi-build.spec.ts`, and `nx-rust/test/README.md` describes the fixture and the three files.

Checks: `vitest list` gives the same 765 entries before and after. `verification-changes` is complete with nothing lost, and `test-changes` is complete with six tests moved and none gone. The three files pass locally with no skips (15 tests), as do `check` and `check:assumptions`. The full unit suite was left to CI on the pull request.
