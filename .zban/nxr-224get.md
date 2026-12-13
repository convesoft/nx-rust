---
title: Track the executor version when Nx loads two copies of nx-rust
status: todo
type: bug
tags:
  - backlog
discovered_from: nxr-j04frm
created_at: 2026-12-13T17:58:33Z
---

Nx 24.0.6 searches .nx/installation first for graph plugins and the repository root first for executors. In both plugin modes, a reviewer measured pluginVersion 9.9.9 on an inferred target while the 8.8.8 executor ran. This predates the alias changes. An executor-only upgrade could restore an older build.

- [ ] Install distinguishable copies at both locations and measure which copy creates the graph and which runs tasks. Include a path or alias that loads the root copy and a single-installation control.
- [ ] Change only the executor package and compare real Nx hashes and restores in both plugin modes. Ensure the key covers both relevant versions, or disable reuse where identity cannot be established.
- [ ] Check whether separately installed aliases can evade the overlap check. Record a separate issue if they can.

See REQ-INPUT-FILES, REQ-COMPATIBILITY and GOAL-TRUSTED-CACHE.
