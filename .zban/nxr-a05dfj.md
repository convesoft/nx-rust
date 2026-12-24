---
title: Compare the baseline's rows, not its bytes, after a refused refresh
status: in-progress
type: bug
discovered_from: nxr-e3ae3s
created_at: 2026-12-24T19:55:39Z
---

Goal: a `coverage-baseline` refresh in which cargo-affected stores nothing keeps the previous baseline in a real repository, not only in a small fixture.

Context: nxr-e3ae3s restores the context record where `coverage.db` holds the same bytes as before. In convesoft/mara with 1.0.0-rc.6 it never does: `collect --diff` sets `fingerprints.last_seen` to the current second each time it selects tests (`selection.rs`, `db.touch`, in 0.4.1 and at c21ef98). The test passed because the fixture's status and collection end within one second. The time only orders which old fingerprints cargo-affected evicts.

- [ ] The regression test makes `last_seen` change in the refused run, and fails with the byte comparison
- [ ] The comparison covers every table and column except `fingerprints.last_seen`, and a database that cannot be read cleanly leaves no record
- [ ] The scenario works in a copy of convesoft/mara with the built package
- [ ] `ADR-AFFECTED-BASELINE-CONTEXT` describes the comparison
