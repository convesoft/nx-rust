---
title: Link each verifies marker to the test that proves the contract
status: done
type: task
created_at: 2026-12-25T16:16:54Z
closed_at: 2026-12-25T16:27:28Z
---

Mara ties a contract to a test result only when the `@mara verifies` marker sits directly above that test. On 99f45b8, 102 links resolve to something else: a `describe`, a helper that generates tests, the top of a file, or the `verify.cjs` driver.

- [x] Move each such marker in `nx-rust/test` onto the tests that assert the contract. Drop it where no test in the group does.
- [x] Leave the six links in `verify.cjs`, which is a driver and not a test runner.

## Done when

- [x] `verification-snapshot` shows no `verifies` link in `nx-rust/test` or `nx-rust-e2e` on anything but a test.
- [x] `verification-changes` and `test-changes` against 99f45b8 show no contract without a check and no test gone.
- [x] The changed cache-key specs, `check` and `check:assumptions` pass, and CI passes on the pull request.

## Summary of Changes

- `verifies` links that are not on a test went from 102 to 6, all in `verify.cjs`. The same 75 contracts have a check, and those with a marker on a real test went from 49 to 73. The other two are checked by `enforces` markers.
- Three matrices in `cache-keys.spec.ts` now declare `it.each` in the spec, so that the marker sits on a test: `keys must differ after`, `keys with declared files` and `keys with the test mode`. The names of the 152 tests in the four specs that use the matrix helper are unchanged.
- Dropped where no test in the group proves the contract, while other tests still check it: `REQ-AFFECTED-TESTS` on "selected tests whose binary is gone", `REQ-SELECTION-SAFETY` on "a collection with skipDependencyCoverage" and "the report before a --diff collection", `REQ-BASELINE` on "the filtersets of the planned tests", and `REQ-EXTERNAL-DEPS`, `ADR-LOCKFILE-TASK` and `REQ-STABLE-FEATURES` on "the workspace's %s task". `ADR-WORKSPACE-FEATURES` left the two groups of `workspace-inputs.spec.ts` for the ordinary test in that file that already had it.
- `ADR-TEST-SELECTOR` moved from `affected-coverage.spec.ts` to the test in `affected-runs.spec.ts` that checks the three commands: cargo-affected selects, nextest runs and Cargo runs the doctests.

Checks: `cache-keys.spec.ts` and `lockfile-keys.spec.ts` (99 passed, 2 skipped), build, lint and types, formatting, `check:assumptions`, and both Mara comparisons with 99f45b8. `verification-changes` lists each moved link as lost, because it compares the declaration; a comparison by contract shows none without a check. `test-changes` lists no lost test. CI on the pull request covers the full unit and end-to-end suites.

Review follow-up: two reviews found contracts whose links no longer covered a distinct promise. A list of every test that lost a group's marker gave 182 pairs of a test and a contract. Each was compared with the contract text, and links were restored where the test checks a promise of its own, such as `REQ-INIT` on the missing-tool warnings, `REQ-RELEASE` on dependents and requirements, and `REQ-INPUT-FILES` on the matrices for hidden members. The others stay out because the test asserts something that the contract does not promise, or a promise that another linked test covers. Five more matrices now declare `it.each`: `keys with the lockfile task: must differ after` and four in `workspace-inputs.spec.ts`.
