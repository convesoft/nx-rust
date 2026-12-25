---
title: Run the test suites on Vitest instead of Jest
status: done
type: task
created_at: 2026-12-25T17:10:27Z
closed_at: 2026-12-25T17:25:05Z
---

Goal: run the unit suite and the end-to-end suite on Vitest, so that Mara can read a result per test (`mara results read --reporter vitest`; Mara has no Jest reader). No test, assertion or safeguard is lost.

- [x] Both suites run on Vitest under the target names `test` and `e2e`, with the inputs, caching and `dependsOn` they had, and Jest is gone.
- [x] The heaviest-first order, the deterministic shards from pinned timings and the timings reporter work on Vitest. The four shards run each spec file exactly once.
- [x] `NX_RUST_FAIL_ON_SKIPPED_TESTS` still fails a run, names each skipped test, ignores a run with a name filter and is part of the cache key.
- [x] The cases that Jest listed at the base and those that Vitest lists are the same, by file, full name and count, with each difference explained.
- [x] `test-changes` and `verification-changes` show no lost test or contract link.
- [x] `mara results read --reporter vitest` accepts the report.
- [x] Documentation, `t3.json`, `.berth.toml` and the CI files name the new runner.

Done when: the full unit suite and the end-to-end suite pass on Vitest, and lint, types, formatting, Mara and zban checks pass.

The `tests-passed` gate in CI is a separate change.

## Summary of Changes

- Both suites run on Vitest 5.1.2 through explicit `vitest run` targets. `@nx/vitest` would have added `@nx/eslint`. `@nx/plugin` and `ts-node` had no other use than Jest and are gone too.
- Names: 1,276 unit cases in 88 files and 23 end-to-end cases before and after, each name unique. 15 unit names differ: 13 print an object of `it.each` in Vitest's format, and 2 are in the renamed `test-sequencer.spec.ts`. `taskTitleValueFormatTruncate: 0` keeps Vitest from cutting values, which had made 16 names ambiguous.
- `compatibility.spec.ts` failed in the trial because Vitest fails a synchronous test that overran its limit, which Jest does not. With a limit of 20 ms, the same test fails on Vitest with `TestTimeoutError` and passes on Jest. Most tests here are synchronous, so the default limit is now 120 seconds instead of 5.
- The harness keeps the variables that Vitest sets, such as `DEV`, `MODE` and `TEST`, from the commands of the fixtures.
- Both reports go to `dist/vitest`, with the line of each test. Mara reads 1,299 cases, and 58 of 79 contracts pass `tests-passed` on a machine that skips 26 tests. Of the others, 9 have a skipped test there, 6 have a marker in `verify.cjs` and 6 decisions have no linked test.

Checks: the full unit suite (1,250 passed, 26 skipped for missing tools), the end-to-end suite (23 passed), `check`, `check:assumptions`, `verification-changes` and `test-changes` against a86dc40 (both `complete`, nothing lost). The four shards, with and without a timing profile, ran 88 files, each once. The skip guard failed a run and named the test, and passed with `-t` and without skips. CI on the pull request covers the skipped tests.

Review follow-up: files named only `test.ts` or `spec.ts` run again, as on Jest. A test without a function, which Vitest takes for `todo`, fails a run with the skip guard. The timing profile's contents are part of the cache key of `test`. Each was checked with a probe file or profile. On the first CI run, the four shards passed 1,277 unit cases, as many as Jest on a86dc40.
