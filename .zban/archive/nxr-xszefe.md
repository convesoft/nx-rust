---
title: Configure Berth to queue Nx and fixture builds while leaving the local registry free
status: done
type: task
created_at: 2026-12-13T14:55:54Z
closed_at: 2026-12-13T15:05:06Z
---

Share command rules across agent hooks and keep machine settings local.

- [x] Add repository rules and verify shared, exclusive and pass-through commands with Berth.

## Summary of Changes

Added shared Nx and Cargo fixture checks, exclusive timed runs and exemptions for the local registry and watch mode. Verified 39 commands in `berth explain` and all three adapters. `pnpm nx run-many -t build lint test`, `pnpm nx format:check --all` and `zban check` passed.
