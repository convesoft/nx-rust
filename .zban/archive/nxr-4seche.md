---
title: Remove tests that prove nothing and shorten CI
status: done
type: task
created_at: 2026-12-26T11:08:23Z
closed_at: 2026-12-26T13:22:01Z
---

The test suite is slow and holds tests that cannot catch a mistake. Make it faster without losing a check that has caught real mistakes.

- [x] Baseline: ten full local runs, CI wall time and the rate of CI failures without a cause in the change
- [x] List the tests that caught mistakes in the last 30 days, in CI and in local agent sessions
- [x] Mark every other test keep, trim or delete
- [x] Remove or trim the marked tests, with no requirement losing its last check
- [x] Measure again, and fix what holds up CI wall time if it did not drop

Done when one pull request holds the change with the numbers before and after, and `test`, `verify:e2e`, `check`, `check:assumptions` and `contract-tests.mts` pass.

## Summary of Changes

Few tests were junk, because #143 had already cut the suite from 2,406 to 1,161 unit tests twelve days earlier. CI is faster mainly because of the changes to its jobs.

| Measure | Before | After |
| --- | --- | --- |
| CI wall time, median | 315 s (11 runs) | 238 s (3 runs: 242, 238, 237) |
| Unit test time summed over the shards, median | 1,834 s | 1,711 s (2 runs) |
| Runner time of all jobs, median | 1,115 s | 1,176 s |
| Unit suite on a quiet 32-thread machine | 223 s, 244 s | 237 s, 251 s |
| Unit test cases | 1,294 | 1,289 |

The unit suite did not get faster locally. Three test files run at once there (`maxWorkers`), so its duration is a third of the summed time, and the removed tests took seconds of that.

### Failures without a cause in the change

- CI: 7 of 257 runs in 30 days. Three were races in tests, fixed in #128 and #133. Four were failed downloads of the Mara grammars, fixed in #183.
- Locally: none. Ten full runs of `cb9053c` passed all 1,293 unit and 23 end-to-end tests each time, at loads up to 314.

### Tests that caught mistakes

- `affected-coverage-baseline.spec.ts`, the first three tests: a baseline that recorded too many `NEXTEST_*` variables, and a context record lost after a refused collection (#170).
- `wrong-cache-hits.spec.ts`: stale builds behind a linked `.cargo/config.toml` (nxr-j675ja, fixed in #189).
- `linked-files.spec.ts`, and the key and replay tests of `clippy-conf-dir.spec.ts`: they replace the tests that caught the link defects of #136.

### What was removed

- `error-codes.spec.ts`, which checked that numbered error codes, a rejected feature, stay absent. `ADR-NO-ERROR-CODES` is now a pure scope decision without a check.
- Repeated cases in `affected-coverage`, `stage`, `targets`, `configured-tools` and `dotenv-check`, and assertions in `executors`, `init`, `missing-tools`, `redirections`, `run-arguments` and `verbose-command` that could not fail or tested Cargo or Nx.
- `version-req.spec.ts` now asserts Cargo's exact exit code.

### What held CI up

- `wrong-cache-hits.spec.ts` is one test of 196 s, longer than any balanced shard. Check and Clippy now run beside build and test in a target folder of their own, and it takes 138 s. With the link discovery of #189 removed, the old and new versions report the same three wrong hits.
- The unit tests run on six shards instead of four.
- Each shard installs its toolchains, zsh and tools at the same time.
- The contracts' tests are checked in the required job `check` instead of a job before it.

### Checks

`test`, `verify:e2e`, `check`, `check:assumptions` and `contract-tests.mts` (73 of 73 contracts) pass. Eleven deliberate defects in the plugin, one for each of eleven sampled tests that stay, were all caught.

### Ruled out

- Removing half of the suite: two passes over all 753 test declarations outside the list above, the second one arguing for removal, found nothing more that proves nothing.
