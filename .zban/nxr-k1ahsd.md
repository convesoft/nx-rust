---
title: Check affected test selection after another batch group writes a file
status: in-progress
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-1tmme6
created_at: 2026-11-20T18:58:03Z
---

Nx 24.0.6 can reuse the first group’s workspace context. A newly written file may exist on disk but have an empty owner list, bypassing the fallback for unknown owners.

- [x] Use two test groups in one batch. Have the first write a file changed against the baseline. Compare the second group’s owners, glob matches and selection with a fresh process.
- [ ] If tests can be skipped, refresh the context or fall back safely. Verify the regression with the real inspector and preserve handling of invisible changes.

See `REQ-SELECTION-SAFETY`, `GOAL-TRUSTED-CACHE`.
