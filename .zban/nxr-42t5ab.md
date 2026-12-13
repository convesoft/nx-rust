---
title: Check intersecting custom build globs beyond known Cargo artifacts
status: todo
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-2m21ya
discovered_from: nxr-aa287j
created_at: 2026-12-13T17:34:30Z
---

Two custom builds of one crate can declare overlapping outputs that name no final file in Cargo metadata. The collision check compares concrete paths, identical globs and globs under literal directories. A wildcard in a parent folder can hide an overlap from those checks.

- [ ] Compare `rust/target/*/*.d` against `rust/target/debug` and `dist/*.d` against `dist/pa.*` with real Nx cache writes and restores. Check which shared files the two Cargo invocations can overwrite.
- [ ] Where the overlap can restore the wrong files, refuse it before Cargo runs. Include disjoint profile and exclusion controls. Preserve the shared matcher for known files.

See `ADR-STAGED-BUILDS`, `REQ-CACHE-OUTPUTS` and `REQ-BATCHING`.
