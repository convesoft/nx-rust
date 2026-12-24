---
title: Compare the baseline's rows, not its bytes, after a refused refresh
status: done
type: bug
discovered_from: nxr-e3ae3s
created_at: 2026-12-24T19:55:39Z
closed_at: 2026-12-24T20:01:34Z
---

Goal: a `coverage-baseline` refresh in which cargo-affected stores nothing keeps the previous baseline in a real repository, not only in a small fixture.

Context: nxr-e3ae3s restores the context record where `coverage.db` holds the same bytes as before. In convesoft/mara with 1.0.0-rc.6 it never does: `collect --diff` sets `fingerprints.last_seen` to the current second each time it selects tests (`selection.rs`, `db.touch`, in 0.4.1 and at c21ef98). The test passed because the fixture's status and collection end within one second. The time only orders which old fingerprints cargo-affected evicts.

- [x] The regression test makes `last_seen` change in the refused run, and fails with the byte comparison
- [x] The comparison covers every table and column except `fingerprints.last_seen`, and a database that cannot be read cleanly leaves no record
- [x] The scenario works in a copy of convesoft/mara with the built package
- [x] `ADR-AFFECTED-BASELINE-CONTEXT` describes the comparison

## Summary of Changes

- The plugin compares the rows of every table before and after the failed `collect --diff`, without `fingerprints.last_seen`, instead of the bytes of `coverage.db`. A database that cannot be read, or that has a `-wal` file beside it, leaves no record.
- The digest takes 0.5 s for the 491,730 rows of convesoft/mara.
- The regression test's fixture takes longer than a second to list its tests, so the time changes between the status and the collection. It fails with the code of 1.0.0-rc.6.
- Rejected: comparing counts and commits only, because other coverage can have the same.
- Updated ADR-AFFECTED-BASELINE-CONTEXT and the CI page.

Checks: in a copy of convesoft/mara with the built package and cargo-affected at c21ef98, a refresh after `git commit --allow-empty` ran the 6 tests without coverage, ended with "refusing to overwrite stored coverage" and kept the record. An affected run of `mara-engine:test` after an edit in `relink.rs` then ran 1 of 219 tests. The regression test passes with cargo-affected 0.4.1 and at c21ef98. Build, lint, the unit suite in two shards (1245 passed, 10 skipped), format, Mara and zban checks, and the end-to-end suite.
