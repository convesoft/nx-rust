---
title: Reject a replaced lockfile task before Cargo runs
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-ym403k
created_at: 2026-11-16T12:55:18Z
closed_at: 2026-12-13T17:21:50Z
---

A workspace-level script or project target named `lockfile` can retain enough metadata to pass the guard. Cargo then runs and the task incorrectly reports lockfile drift. Renaming via `targetNames` avoids the collision.

- [x] Exercise both replacement forms in the mixed-project fixture. Inspect the resolved executor even when inferred metadata remains.
- [x] Require the plugin executor for the lockfile task and the Hakari drift check. Verify the diagnostic names the replacement and remedy, Cargo never starts and no result is restored.

See `REQ-EXTERNAL-DEPS`, `REQ-MIXED-PROJECTS`, `ADR-LOCKFILE-TASK`.

## Summary of Changes

Nx 24.0.6 kept Cargo metadata on a replacement script. With either a script or an explicit project target carrying that metadata, the old lockfile guard ran `cargo check` and reported drift. Both Hakari replacements let Nx restore a cached success. A check inside the crate executor alone would miss those hits.

`createDependencies` now compares the final executor with `@convesoft/nx-rust:lockfile` for the workspace's inferred lockfile and Hakari checks. A mismatch fails graph creation and names the project, target, manifest, executor and `targetNames` setting. Updated REQ-MIXED-PROJECTS and verified REQ-EXTERNAL-DEPS, ADR-LOCKFILE-TASK, REQ-STABLE-FEATURES and REQ-TARGET-NAMES.

- `pnpm nx test nx-rust --testPathPatterns=mixed-projects.spec.ts --skip-nx-cache --runInBand` failed all four regression cases before the fix and passed afterward. Each case warmed the cache, rejected the replacement without a cache hit or Cargo task, then ran the renamed target. The tests use real Nx and Cargo with a stub cargo-hakari.
- `pnpm nx test nx-rust --testPathPatterns=configuration.spec.ts --skip-nx-cache --runInBand` passed, including collisions on a custom lockfile name.
- `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed.
- CI on this pull request covers the full unit and end-to-end suites because of the local memory limit.

After review, updated the lockfile guide to explain the graph failure and link to the targetNames setting. Rechecked the guide link, formatting, Mara schema and project validation, and zban.
