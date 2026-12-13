---
title: Track the executor version when Nx loads two copies of nx-rust
status: done
type: bug
tags:
  - backlog
discovered_from: nxr-j04frm
created_at: 2026-12-13T17:58:33Z
closed_at: 2026-12-13T18:26:06Z
---

Nx 24.0.6 searches .nx/installation first for graph plugins and the repository root first for executors. In both plugin modes, a reviewer measured pluginVersion 9.9.9 on an inferred target while the 8.8.8 executor ran. This predates the alias changes. An executor-only upgrade could restore an older build.

- [x] Install distinguishable copies at both locations and measure which copy creates the graph and which runs tasks. Include a path or alias that loads the root copy and a single-installation control.
- [x] Change only the executor package and compare real Nx hashes and restores in both plugin modes. Ensure the key covers both relevant versions, or disable reuse where identity cannot be established.
- [x] Check whether separately installed aliases can evade the overlap check. Record a separate issue if they can.

See REQ-INPUT-FILES, REQ-COMPATIBILITY and GOAL-TRUSTED-CACHE.

## Summary of Changes

Nx 24.0.6 inferred xtask:build with graph plugin 9.9.9 under .nx/installation and ran the root executor 8.8.8. A temporary log in the executor confirmed that selection. In both plugin modes, changing only the executor to 8.8.9 preserved hash 4549805179730313841. Nx restored the deleted executable without calling cargo build. Changing the graph package alone already invalidated the key.

The graph now resolves the executor root first. When the copies differ, the protected pluginVersion option carries both versions. A root npm input still covers the executor's dependencies when Nx analyzes the lockfile. Missing versions disable caching. REQ-INPUT-FILES records this contract under GOAL-TRUSTED-CACHE. The installation tests also cover REQ-COMPATIBILITY.

In both modes the fixed build restored hash 12571669597772574499 on an unchanged run. The executor-only upgrade rebuilt with 3742766297618798226. The subsequent graph-only upgrade rebuilt with 3443677205889927473. The single installation reused its build. A path loading the root package ignored an unused installation change. Updating the locked tslib dependency invalidated the build with either graph package.

Two separately installed aliases split the root and member manifests of one workspace without triggering the overlap check. Recorded the reproducer in nxr-gvxvc9.

- Passed `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` serially for installation.spec.ts (16), caching.spec.ts (49) and plugin-version.spec.ts (8).
- Passed `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`.
- CI on this pull request covers the full unit and end-to-end suites under the local memory constraint.
