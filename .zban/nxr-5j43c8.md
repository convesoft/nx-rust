---
title: Show subprocess output when a test status assertion fails
status: draft
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-cq1cx1
created_at: 2026-11-15T12:14:12Z
---

Many unit and end-to-end tests match `output: expect.any(String)`. A failed status check can hide the diagnostic the test needed.

- [ ] Find the status assertions in both suites and use `expectStatus` or an equivalent helper. Keep assertions about specific output.
- [ ] Induce one failure to confirm Jest displays the output, undo it and run each affected suite.

See `REQ-DIAGNOSTICS`.
