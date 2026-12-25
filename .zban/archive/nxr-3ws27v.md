---
title: Affected runs fail after a test file is deleted
status: done
type: bug
priority: high
discovered_from: nxr-t5cdax
created_at: 2026-12-25T07:14:34Z
closed_at: 2026-12-25T07:26:19Z
---

Goal: after an integration test file is deleted, `test` in affected mode runs the remaining selected tests.

Reproduced on 2026-12-25 with cargo-affected 0.4.1, nextest 0.9.152 and the `affected-tests` fixture: collect a baseline, delete `rust/crates/app/tests/data.rs`, then `nx run-many -t test`. cargo-affected still selects the tests of the deleted binary, because their stored lines changed. `selectionFiltersets` names it as `binary_id(=app::data)`, and nextest refuses a filterset whose binary does not exist ("operator didn't match any binary IDs", status 94). Every `test` task of the group fails, also those of other crates, until the baseline is collected again.

`collect --diff` fails the same way inside cargo-affected, in its own `default-filter`. The target avoids that where it collects everything for the deleted file (`ADR-FULL-BASELINE-COLLECTION`), but not with `diffOnly`.

- [x] Leave out selected tests whose binary Cargo no longer reports, and keep a crate's other selected tests
- [x] A test with the real cargo-affected deletes a test file and expects the group to pass
Not done here: `collect --diff` with `diffOnly` still fails inside cargo-affected. A report to max-sixty/cargo-affected needs the maintainer's word.

## Summary of Changes

- An affected run leaves out selected tests whose binary Cargo no longer reports, by the IDs that nextest gives each kind of target. The other selected tests of the crate still run. Tests of a package that the plugin does not know stay selected.
- A rename was not affected: the new file has no coverage, so all tests of the crate run and no binary is named.
- Checks: the new test in `affected-coverage.spec.ts` deletes and renames a test file with the real cargo-affected 0.4.1. It fails without the change with the error above. CI on the pull request covers the full suites.
