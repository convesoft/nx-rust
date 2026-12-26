---
title: Remove tests that prove nothing and shorten CI
status: in-progress
type: task
created_at: 2026-12-26T11:08:23Z
---

The test suite is slow and holds tests that cannot catch a mistake. Make it faster without losing a check that has caught real mistakes.

- [ ] Baseline: ten full local runs, CI wall time and the rate of CI failures without a cause in the change
- [ ] List the tests that caught mistakes in the last 30 days, in CI and in local agent sessions
- [ ] Mark every other test keep, trim or delete
- [ ] Remove or trim the marked tests, with no contract losing its last check
- [ ] Measure again, and fix what holds up CI wall time if it did not drop

Done when one pull request holds the change with the numbers before and after, and `test`, `verify:e2e`, `check`, `check:assumptions` and `contract-tests.mts` pass.
