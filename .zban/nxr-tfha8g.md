---
title: Check for stale build inputs when Nx processes scan concurrently
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-1tmme6
created_at: 2026-11-20T19:34:49Z
---

Even after a context reset, Nx 24.0.6 can wait on `nx_files.lock` and reuse another process’s scan. A directory may have been listed before Cargo wrote a file that a build script uses. The effect on an actual cache entry remains unconfirmed.

- [ ] Hold the scan in a second process across the write. Check whether the post-build scan misses an undeclared file and whether the result can be restored. Record a negative result too.
- [ ] Measure the cost of any fresh scan and discuss a remedy or accepted limit with the maintainer. Record the evidence here and any durable change in Mara.

See `REQ-BUILD-INPUT-CHECK`, `GOAL-TRUSTED-CACHE`.
