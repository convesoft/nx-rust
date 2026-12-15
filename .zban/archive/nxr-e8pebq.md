---
title: Decide whether shared Cargo commands should hide allowed warnings
status: cancelled
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-tjxcvx
created_at: 2026-11-22T11:50:24Z
closed_at: 2026-12-15T09:19:52Z
---

With `CARGO_BUILD_WARNINGS=allow` or `build.warnings` set to `allow`, Cargo 1.97+ can suppress human warnings while retaining them in JSON. Shared commands render those messages. Only the displayed output differs.

- [ ] Compare plain `cargo check -p` with a shared command for both settings. Include Cargo 1.91, which ignores the policy.
- [ ] Record the intended output. If it changes, test with real Cargo and confirm errors and task results stay intact.

See `REQ-BATCHING`.

## Reasons for Cancelling

The maintainer chose to cancel optional work. Hiding allowed warnings in shared JSON output would change presentation only. Keep the existing output and the failure rules in REQ-BATCHING. The proposed cross-version comparison was not run.
