---
title: Fail CI when a contract's linked test did not run and pass
status: done
type: task
created_at: 2026-12-25T17:49:57Z
closed_at: 2026-12-25T17:53:54Z
---

A `@mara verifies` marker says which test checks a contract. Nothing in CI shows that this test ran and passed on the commit. Both suites now write Vitest reports with the line of each test, and Mara's gate `tests-passed` can judge a contract by them.

## Done when

- [x] CI judges every accepted contract with a `verifies` link by the reports of the four unit shards and one end-to-end run, and the result counts towards `Build, lint, test and format`.
- [x] The list of contracts comes from Mara. A contract that only `enforces` markers check is left out, and an empty list fails.
- [x] A failure names the contract, the test and the reason. A missing, empty or unreadable report fails.
- [x] Results count only for the commit that their job tested.
- [x] The six markers in `verify.cjs`, which no runner reports, are gone, and each of those contracts has a linked test.
- [x] Probes on small reports show a pass, a failed, a skipped and a missing test, a missing shard and a marker on a `describe`.
- [x] The same evaluation runs locally, and AGENTS.md and verification.mara.md describe it.

## Summary of Changes

- `tools/scripts/contract-tests.mts` lists the accepted contracts with a `verifies` link from Mara's `enforcement-map`, asks the gate `tests-passed` about them and prints the contract, test and reason of each failure. CI and local runs use it.
- Each unit shard and the end-to-end run on stable Cargo reads its own report with `mara results read --candidate <its checked-out commit>` and uploads the rows. The new job `contract-tests` names the five files, so a missing one fails, and asks for its own commit, so rows of another one are `stale`. `Build, lint, test and format` requires its result to be `success`. The grammar steps moved to a composite action that both jobs use.
- Removed the six markers from `verify.cjs`. It is a manual driver that CI does not run, its docs do not mention the markers, and each of the six contracts is linked to between 3 and 17 tests in the suites. No Mara rule or schema changed.

### Probes

A scratch Mara project with two linked contracts, one contract that only `enforces` checks, and a real Vitest run for each of two "shards":

| Probe | Exit | Output |
| --- | --- | --- |
| All pass | 0 | 2 of 2 contracts passed, the `enforces` one not counted |
| Failed case of an `it.each` | 1 | REQ-ONE, `one.spec.ts:6 "each %i" failed`, with the case |
| Skipped test | 1 | REQ-TWO, `"subtracts" was skipped` |
| Linked test without a result | 1 | REQ-TWO, `"new" was not run` |
| Spec file that does not load | 1 | REQ-TWO, `"subtracts" was not run` |
| File of a shard missing | 1 | `Cannot read the test results s3.json` |
| Shard left out of the request | 1 | REQ-TWO, `"subtracts" was not run` |
| Report without tests | 1 | `The test results s9.json hold no test` |
| Broken JSON | 1 | `Cannot read the test results e.json` |
| Results of another commit | 1 | both contracts, `has results of another commit only` |
| Marker on a `describe` | 1 | REQ-ONE, `"one" is not a test` |
| No linked contract, or no grammar | 1 | `Mara lists no accepted contract with a linked test` |

### Checks

- `test`: 1,250 passed and 26 skipped, on a machine without the optional tools. `verify:e2e`: 23 passed. `check` and `check:assumptions` passed.
- `node tools/scripts/contract-tests.mts` on these reports: 64 of 73 contracts pass in 1.8 s. The other nine fail, each only for tests skipped on this machine. CI installs the tools and skips nothing.
- The workflow itself, with all 73 contracts, is covered by CI on the pull request.

Review follow-up: the results are kept for 30 days, as long as GitHub lets failed jobs be repeated. AGENTS.md says that Mara also counts a marker inside a test's body, which the gate therefore does not reject.
