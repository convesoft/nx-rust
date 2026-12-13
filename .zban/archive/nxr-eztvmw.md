---
title: Allow either Cargo log order in the concurrent plugin entries test
status: done
type: bug
discovered_from: nxr-hjpc99
created_at: 2026-12-13T19:18:30Z
closed_at: 2026-12-13T19:19:41Z
---

The [CI job on unrelated PR #128](https://github.com/convesoft/nx-rust/actions/runs/49151071298/job/151197927468) at c9e5e53 logged tools/Cargo.toml before Cargo.toml. Both calls were correct. The assertion in nx-rust/test/plugin-entries.spec.ts:120 dates to b9415a5 and expects the root call first even though Promise.all starts both entries together. See ADR-METADATA-NO-DEPS and ADR-NO-METADATA-CACHE.

## Done when

- [x] Accept either log order for the two concurrent calls. Keep exact arguments, working directories, counts and per-entry checks.
- [x] Reproduce the reversed log before and after the change and reject invalid calls in scratch.
- [x] Run the focused spec in the CI environment, serial build and lint, format, Mara and zban checks.

## Summary of Changes

The test now checks for exactly two calls and compares each full workspaceCall object with toContainEqual. Promise.all and the per-entry checks stay in place. Serializing the calls would lose the overlap the test exercises. Production code, the shared wrapper and Mara contracts are unchanged.

- Replayed JSON lines through CargoWrapper.calls in disk scratch and ran the spec's assertion with Jest. The tools-first log failed before and passed after. Root first passed both times. Duplicate, missing and extra calls, a wrong cwd and a missing --no-deps argument all failed after the change.
- With agent variables unset and CI=true GITHUB_ACTIONS=true NX_DAEMON=false, `berth pnpm nx test nx-rust --testPathPatterns=test/plugin-entries.spec.ts --skip-nx-cache --runInBand` passed all 12 tests.
- `berth pnpm nx run-many -t build lint --parallel=1` passed all seven tasks. `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed.
- Local tests stayed focused due to the memory limit. Pull request CI covers the full unit and end-to-end suites.
