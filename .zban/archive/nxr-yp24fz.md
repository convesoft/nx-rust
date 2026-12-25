---
title: Prove that a cached subset never passes for the full suite
status: done
type: task
created_at: 2026-12-25T15:32:26Z
closed_at: 2026-12-25T15:39:06Z
---

Adoption of govern-verification. The promise examined is `REQ-TEST-MODE-KEY`: a subset result stored for affected mode must never pass for a full run, or a broken test looks green.

The end-to-end check of that promise had no link to it, and no test showed the harm itself, a broken test hidden behind a passing subset.

## Tasks

- [x] Break the key and its guard in isolated copies and see which tests fail
- [x] Add a test with a broken test that the subset leaves out
- [x] Link the existing checks to the requirement
- [x] Compare the revisions and run the full checks

## Summary of Changes

- Added a test to `affected-runs.spec.ts`: a subset that leaves out a broken test passes and is cached, the full run then executes and fails on that test, and the subset still comes from the cache for its own mode.
- Linked two existing tests and `hashedModeProblem` to `REQ-TEST-MODE-KEY`.

Faults put into isolated clones, run against the tests of the mode, the baseline and the cached subset. The control passed.

| Fault | Caught by |
| --- | --- |
| The key says `full` in affected mode | The new test, at its assertion that nextest runs, and 10 others |
| The key omits the baseline commits | The cache key matrix, the run through Nx and 5 others |
| Only the key's command always says `full` | 9 tests, because the executor then refuses the subset |
| Only the executor's guard is off | `refuses a selection where the baseline changed after hashing` |

Limits: the new test uses a stand-in for cargo-affected and needs cargo-nextest, without which it is skipped. Reassess when the key gets another source, when the guard moves, or when Nx changes when it hashes runtime inputs.

Checks: `verification-changes` and `test-changes` against 8c98127 report no loss and one more test. `check`, `check:assumptions` and `test` pass, with 1,250 passed and 22 skipped.
