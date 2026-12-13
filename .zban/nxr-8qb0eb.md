---
title: Diagnose an unsupported Cargo selected by a task
status: in-progress
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-sefq12
created_at: 2026-11-14T16:39:08Z
---

Graph creation can use a supported Cargo while a crate’s `.env` selects an older one through `RUSTUP_TOOLCHAIN`. Checking metadata shape alone can leave a misleading package ID error.

- [x] Reproduce the mismatch with a task toolchain below 1.91 and a supported graph toolchain. Check both single and batched tasks.
- [ ] Check the task’s actual Cargo version before execution. Report the detected version, the minimum and the setting that selected it. Verify 1.91 still works.

See `REQ-COMPATIBILITY`, `REQ-DIAGNOSTICS`.
