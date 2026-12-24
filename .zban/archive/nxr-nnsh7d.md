---
title: Collect the coverage baseline in full where --diff leaves whole-crate runs
status: done
type: bug
created_at: 2026-12-24T23:21:33Z
closed_at: 2026-12-24T23:59:03Z
---

Goal: after a successful `coverage-baseline` without `--fullCollect`, no affected run takes all tests of a crate because of a file that was committed before the collection (`REQ-BASELINE`).

Context: reported from convesoft/mara on 2026-12-24 with 1.0.0-rc.7 and cargo-affected at c21ef98. `collect --diff` keeps the tests that it does not select at the commit of their last collection. Affected runs compare with every commit of the baseline, so a file that coverage cannot narrow (`ADR-AFFECTED-TESTS-WIDENING`) stays in their range: a comment in the root `Cargo.toml`, a `.ts` test file, or a Rust file without coverage. cargo-affected leaves the `metadata` tables of a manifest out of its fingerprint, and the comment was in one, so it reports the baseline as usable. The refresh took 4 minutes and affected runs still took all tests of `mara`.

Out of scope: finding manifest changes that cannot affect tests. That needs the maintainer's decision.

- [x] Reproduce with the real cargo-affected
- [x] The target collects everything where a diff collection would leave a whole crate or the full suite, by the rules that the test runs use, and names the files
- [x] A Rust file that still has no coverage after `--diff` leads to a full collection in the same run, and one that gained coverage does not
- [x] A file that can never have coverage does not make later refreshes full
- [x] A refresh that stores nothing still keeps the baseline, and `diffOnly` still collects with `--diff`
- [x] `REQ-BASELINE`, the decision and the CI page describe it
- [x] The scenario works in a copy of convesoft/mara with the built package

## Summary of Changes

- `remaining-changes.ts` applies `widenSelection`, which the test runs use, to the files committed since the collections that `--diff` keeps. The target collects everything where that takes a whole crate or the full suite, and names up to three files. It checks before `--diff`, and again after it from the stored coverage.
- A full collection for this reason keeps the earlier baseline until it succeeds, and puts it back after a failure.
- With `diffOnly` the target runs `--diff` and warns.
- The target fails where another process holds the baseline open (a `-wal` file), instead of reporting success or replacing the database.
- Not counted: uncommitted files, crates with `affectedTests = false`, crates without coverage, integration tests of a binary's own crate, and tests that a `[[workspace.metadata.affected.rule]]` selects.
- Accepted: the prediction can ask for a full collection that `--diff` would have made unnecessary, in the cases that ADR-FULL-BASELINE-COLLECTION names.
- Added ADR-FULL-BASELINE-COLLECTION, updated REQ-BASELINE and the CI page.
- Follow-up: nxr-t5cdax, a nextest profile with a `default-filter` makes `--diff` run every test.

Checks: in a clone of convesoft/mara with its baseline of 38fa1d6 and cargo-affected at c21ef98, the target without `--fullCollect` named `Cargo.toml`, `programs.test.ts` and `interrupted.rs` and stored 1070 tests at one commit. With an earlier build of this change, an affected run after an edit in `read.rs` then ran 428 of 671 tests of `mara`, and a refresh after an empty commit ended with "refusing to overwrite stored coverage" and kept the baseline. The real cargo-affected tests pass with 0.4.1 and c21ef98. Build, lint, the unit suite in two shards (1251 passed, 10 skipped), format, Mara and zban checks, and the end-to-end suite. No automated test covers a failed write of the record after a full collection. CI on the pull request covers the final head.
