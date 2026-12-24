---
title: Collect the coverage baseline in full where --diff leaves whole-crate runs
status: in-progress
type: bug
created_at: 2026-12-24T23:21:33Z
---

Goal: after a successful `coverage-baseline` without `--fullCollect`, no affected run takes all tests of a crate because of a file that was committed before the collection (`REQ-BASELINE`).

Context: reported from convesoft/mara on 2026-12-24 with 1.0.0-rc.7 and cargo-affected at c21ef98. `collect --diff` keeps the tests that it does not select at the commit of their last collection. Affected runs compare with every commit of the baseline, so a file that coverage cannot narrow (`ADR-AFFECTED-TESTS-WIDENING`) stays in their range: a comment in the root `Cargo.toml`, a `.ts` test file, or a Rust file without coverage. cargo-affected leaves the `metadata` tables of a manifest out of its fingerprint, and the comment was in one, so it reports the baseline as usable. The refresh took 4 minutes and affected runs still took all tests of `mara`.

Out of scope: finding manifest changes that cannot affect tests. That needs the maintainer's decision.

- [ ] Reproduce with the real cargo-affected
- [ ] The target collects everything where a diff collection would leave a whole crate or the full suite, by the rules that the test runs use, and names the files
- [ ] A Rust file that still has no coverage after `--diff` leads to a full collection in the same run, and one that gained coverage does not
- [ ] A file that can never have coverage does not make later refreshes full
- [ ] A refresh that stores nothing still keeps the baseline, and `diffOnly` still collects with `--diff`
- [ ] `REQ-BASELINE`, the decision and the CI page describe it
- [ ] The scenario works in a copy of convesoft/mara with the built package
