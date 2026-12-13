---
title: Reject a replaced lockfile task before Cargo runs
status: in-progress
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-ym403k
created_at: 2026-11-16T12:55:18Z
---

A workspace-level script or project target named `lockfile` can retain enough metadata to pass the guard. Cargo then runs and the task incorrectly reports lockfile drift. Renaming via `targetNames` avoids the collision.

- [ ] Exercise both replacement forms in the mixed-project fixture. Inspect the resolved executor even when inferred metadata remains.
- [ ] Require the plugin executor for the lockfile task and the Hakari drift check. Verify the diagnostic names the replacement and remedy, Cargo never starts and no result is restored.

See `REQ-EXTERNAL-DEPS`, `REQ-MIXED-PROJECTS`, `ADR-LOCKFILE-TASK`.
