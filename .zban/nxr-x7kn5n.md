---
title: Reject optional Hakari dependencies that leave features ununified
status: in-progress
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-k64tm5
created_at: 2026-11-16T17:57:33Z
---

With cargo-hakari 0.9.39, a and b requested features f1 and f2 from x. Both declared an optional, disabled `workspace-hack`. The host was listed and both Hakari checks passed. Building a alone produced f1. Building both produced f1 and f2 under the same key for a.

- [x] Reproduce with real Nx and Cargo. Check `generate --diff`, `manage-deps --dry-run`, a single build, a combined build and a restore.
- [ ] Require the hack dependency to be active for all supported feature selections. Otherwise fall back to `workspace-build` and name the member in the warning. Test both outcomes.

See `REQ-STABLE-FEATURES`, `RISK-HAKARI-GAPS`.
