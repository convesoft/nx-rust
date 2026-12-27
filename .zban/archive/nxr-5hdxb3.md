---
title: Update Mara to 0.4.1-rc.4
status: done
type: task
created_at: 2026-12-27T09:44:04Z
closed_at: 2026-12-27T09:57:16Z
---

`package.json` and the lockfile pin `@convesoft/mara` 0.4.1-rc.3. Update both to 0.4.1-rc.4.

- [x] `package.json` and `pnpm-lock.yaml` name 0.4.1-rc.4 and nothing unrelated changes
- [x] Schema and project validation, the comparison views and the contract check work with the new version

## Summary of Changes

- `package.json` and `pnpm-lock.yaml` name 0.4.1-rc.4, and so do the three `minimumReleaseAgeExclude` entries in `pnpm-workspace.yaml`, without which pnpm refuses a release this new.
- `.mara/` is unchanged.

Checks on 9ff2549 with both versions: schema and project validation report no error. `query list`, `enforcement-map`, `file-grounding`, `grounding`, `enforcement-links` and `affected-tests` print the same rows. `verification-snapshot` has 1,723 rows in both and differs only in the recorded Mara version and the scan hash. `verification-changes` and `test-changes` are `complete` without a loss. `contract-tests.mts` gives the same output for the same reports of both suites. Locally it fails with both versions, because tests of missing optional tools were skipped. CI on the pull request has the tools and covers the contract check and both suites.
