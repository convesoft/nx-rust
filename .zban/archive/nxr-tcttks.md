---
title: Isolate nextest timeout fixtures from host thread settings
status: done
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-d0t9vm
created_at: 2026-11-19T07:58:53Z
closed_at: 2026-12-13T16:44:34Z
---

In `nextest-runs.spec.ts`, the global timeout and interrupt cases rely on crate `a` running before crate `b`. An inherited `NEXTEST_TEST_THREADS=4` overrides the fixture’s single-thread profile and lets b finish early.

- [x] Remove or override the variable for these cases. Run both with the host variable set to 4 and again with it unset. Check the result for the crate whose tests never ran.

See `REQ-BATCHING`.

## Summary of Changes

Removed `NEXTEST_TEST_THREADS` from the environment of the timeout and interrupt cases. The fixture's `test-threads = 1` now controls both runs. Setting a second thread count in the test would duplicate the profile. Linked both cases to REQ-BATCHING.

With CI's checksum-verified cargo-nextest 0.9.152, ran `pnpm nx test nx-rust --testPathPatterns=nextest-runs.spec.ts --skip-nx-cache --runInBand` with `NEXTEST_TEST_THREADS=4` and unset. Before the fix, four threads let b pass before the timeout and start both tests before the interrupt. Both cases failed. All 11 passed with the variable unset. After the fix, all 11 passed in each environment with no skips. Both cases reported a's failed integration test and both of b's tests as unrun.

Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.
