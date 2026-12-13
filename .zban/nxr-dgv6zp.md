---
title: Check affected-test selection when another Nx process scans the workspace
status: todo
type: task
tags:
  - spike
  - backlog
related:
  - nxr-k1ahsd
discovered_from: nxr-tfha8g
created_at: 2026-12-13T18:20:00Z
---

Affected selection resets its in-process Nx context before each group. A concurrent Nx process can supply a file list that predates a new input. The build-input check reproduced this race, but a skipped test across processes remains unconfirmed.

- [ ] Hold another Nx scan across a write to a declared input. Compare owners, glob matches and tests run with a fresh process in both standalone and batched affected runs.
- [ ] Check a write between inspection and the Git change list. Include unchanged, ignored and missing-inspector controls.
- [ ] If any affected tests are skipped, keep inspection fresh or run the full suite when ownership is uncertain. Verify through real Nx. Record a negative result if selection is already safe.

See REQ-SELECTION-SAFETY and GOAL-TRUSTED-CACHE.
