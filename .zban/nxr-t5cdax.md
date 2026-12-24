---
title: A nextest profile with a default-filter makes collect --diff run every test
status: draft
type: bug
discovered_from: nxr-nnsh7d
created_at: 2026-12-24T23:55:37Z
---

Goal: `coverage-baseline` with `--diff` runs only the planned tests, or avoids `--diff`, under a nextest profile that sets its own `default-filter`.

Context: reported from convesoft/mara on 2026-12-25 (CI runs 51685692347 and 51687622743, nx-rust 1.0.0-rc.7, cargo-affected c21ef98, `NEXTEST_PROFILE=ci-affected`). cargo-affected planned 708 and then 6 tests, and nextest ran all 1016 both times, which took longer than a full collection.

Cause, read in cargo-affected's source at c21ef98 and not yet reproduced here: `write_nextest_config` (`src/collect.rs`) puts the selection into `[profile.default].default-filter` of a generated config file. A named profile that sets `default-filter` overrides it, so the selection is lost. `binaries_for_run` exports function maps only for binaries with a selected test, so the other tests end with "reading function map ...: No such file or directory" and store nothing.

The stored baseline stays sound: `update_coverage_for_tests` replaces only rows of tests whose coverage was read, and the others keep their rows and commit. The cost is time.

Decision for the maintainer:

- [ ] Report it to max-sixty/cargo-affected, which should put the selection into the profile that nextest uses
- [ ] Decide whether the plugin should collect everything, or warn, for such a profile until a release has the fix. A full collection takes no longer and leaves one commit
- [ ] Reproduce with the real cargo-affected before changing the plugin

Until then a repository can pass `--fullCollect` under such a profile, or keep `default-filter` out of it.
