---
title: After 1.0, revisit the nested workspace workaround in cargo-affected
status: draft
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-hvw1rq
created_at: 2026-11-16T12:28:27Z
---

cargo-affected 0.4.1 missed changes in a workspace below the Git root. The upstream review on 19 November found no matching report. Keep `diff.relative` until the supported versions handle this case.

- [ ] Recheck upstream and ask the maintainer before reporting externally.
- [ ] Verify a nested workspace with the minimum supported fixed release before removing the workaround. Test that affected crates still run.

See `REQ-SELECTION-SAFETY`, `RISK-CARGO-AFFECTED`.
