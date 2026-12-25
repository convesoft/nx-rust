---
title: A nextest profile with a default-filter makes collect --diff run every test
status: done
type: bug
discovered_from: nxr-nnsh7d
created_at: 2026-12-24T23:55:37Z
closed_at: 2026-12-25T07:14:49Z
---

Goal: `coverage-baseline` with `--diff` runs only the planned tests, or avoids `--diff`, under a nextest profile that sets its own `default-filter`.

Context: reported from convesoft/mara on 2026-12-25 (CI runs 51685692347 and 51687622743, nx-rust 1.0.0-rc.7, cargo-affected c21ef98, `NEXTEST_PROFILE=ci-affected`). cargo-affected planned 708 and then 6 tests, and nextest ran all 1016 both times, which took longer than a full collection.

Cause, reproduced with cargo-affected 0.4.1 and c21ef98: `write_nextest_config` (`src/collect.rs`) puts the selection into `[profile.default].default-filter` of a generated config file. A named profile that sets `default-filter` overrides it, so the selection is lost. `binaries_for_run` exports function maps only for binaries with a selected test, so the other tests end with "reading function map ...: No such file or directory" and store nothing.

The stored baseline stays sound: `update_coverage_for_tests` replaces only rows of tests whose coverage was read, and the others keep their rows and commit. The cost is time.

- [x] Reproduce with the real cargo-affected before changing the plugin
- [x] Under a named profile, `collect --diff` runs only the planned tests and keeps the stored coverage of the others
- [x] A test with the real cargo-affected covers it

Not done here: cargo-affected should put the selection into the profile that nextest uses. A report to max-sixty/cargo-affected needs the maintainer's word.

## Proposal from the convesoft/mara thread (2026-12-25)

An option of `coverage-baseline` that forwards a nextest filterset to the collection, so that a workspace can leave tests out of the baseline without a `default-filter` in the profile. convesoft/mara would then drop `default-filter = 'not binary_id(=mara::performance)'` from `ci-affected` and pass that filterset to the collection and to the affected run. The proposal was not run. It left open whether `cargo affected status` accepts the filterset, whether the test run needs it too, and whether the record of the baseline's context should hold it.

Not needed with the change below: the profile keeps its `default-filter`, which the collection, the status report and the test run all apply. Two results matter if it comes up again:

- nextest runs a test that matches the profile's `default-filter` and any one of the `-E` filtersets, not every one. An exclusion beside another `-E` widens the run.
- cargo-affected c21ef98 passes `-E` to `cargo nextest list`, which reports no tests for a binary that the filterset rules out. `collect --diff` then deletes the stored coverage of that binary.

## Summary of Changes

- Under a profile that `NEXTEST_PROFILE` names, other than `default`, the target passes the names of the planned tests to `collect --diff` as `-E` filtersets. They come from the status report that the target already reads, without the tests that a rule of the repository selects, which `--diff` does not plan.
- The filtersets name no binary. Naming the binary of each test made c21ef98 delete the coverage of 8 of the fixture's 10 tests, and nextest refuses the name of a deleted binary.
- Accepted: a test of the same name in another binary runs as well. A selection above 512 KiB gets no filterset, and every test runs as before.
- `ci.mara.md` describes it. `REQ-BASELINE` already asks for it.
- Checks: `affected-coverage.spec.ts` with cargo-affected 0.4.1 and c21ef98, 14 passed each. The new test fails without the change (9 tests run instead of 4). The unit tests of the filtersets pass. CI on the pull request covers the full suites.
- Found on the way: `nxr-3ws27v`.
