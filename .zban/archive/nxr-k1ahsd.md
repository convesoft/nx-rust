---
title: Check affected test selection after another batch group writes a file
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-1tmme6
created_at: 2026-11-20T18:58:03Z
closed_at: 2026-12-13T17:19:28Z
---

Nx 24.0.6 can reuse the first group’s workspace context. A newly written file may exist on disk but have an empty owner list, bypassing the fallback for unknown owners.

- [x] Use two test groups in one batch. Have the first write a file changed against the baseline. Compare the second group’s owners, glob matches and selection with a fresh process.
- [x] If tests can be skipped, refresh the context or fall back safely. Verify the regression with the real inspector and preserve handling of invisible changes.

See `REQ-SELECTION-SAFETY`, `GOAL-TRUSTED-CACHE`.

## Summary of Changes

`affectedSelection` resets Nx's workspace context once before each group's input inspection. The inspector and the glob then see the files the previous group left on disk. A missing reset export uses the existing full-suite fallback. Coverage collection and the rules for files with no owners stay unchanged. This implements REQ-SELECTION-SAFETY and GOAL-TRUSTED-CACHE.

In the affected-tests fixture, different task environments put basics and app in two groups of one batch. The first group's doctest wrote rust/crates/basics/generated.txt after the baseline commit. A temporary trace in the compiled plugin confirmed that both groups ran in one process. With Nx 24.0.6 before the fix, the second group found the file on disk, but its owners and Nx glob matches were both empty. It skipped app. A fresh process found owners app and runner, matched the file and ran all four app tests. After the reset the second group matched the fresh process on all three observations. Replacing only the inspector would still read the same process-wide list.

The regression in affected-runs.spec.ts failed before the fix and passed afterward. It uses the real Nx inspector, Git and nextest 0.9.152 with a replayed cargo-affected report. Separate fixture runs confirmed that a Git-ignored declared input still ran all four app tests and that an Nx copy without resetWorkspaceContext ran both full suites. Concurrent scans in separate processes remain in nxr-tfha8g.

Passed `pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` separately for affected-runs.spec.ts (14 tests) and affected-selection.spec.ts (25 tests), `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. CI on the pull request covers the full unit and end-to-end suites.
