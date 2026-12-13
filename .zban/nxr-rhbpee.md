---
title: Compare coverage baselines with the test task environment
status: draft
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-d0t9vm
created_at: 2026-11-17T10:07:31Z
---

A variable set only in `.env.test` can cause every affected run to reject a baseline collected in another environment. Moving the variable to `.env` or setting it during collection currently avoids the mismatch.

- [ ] Compare a shared value with distinct crate-specific values. Decide which environments collection can safely reproduce.
- [ ] Test selection when the contexts match and a full run with an explanation when they differ. Revise the decision if the comparison changes.

See `ADR-AFFECTED-BASELINE-CONTEXT`, `REQ-BASELINE`.
