---
title: Measure how baseline age affects test selection
status: draft
type: task
priority: deferred
tags:
  - spike
  - backlog
created_at: 2026-11-12T18:20:01Z
---

The default threshold for full collection is 100 commits. Measure it on a repository with enough history.

- [ ] For one change compare selected tests against baselines 1, 10, 50 and 200 commits behind. Record the extra work and any missed tests.
- [ ] Recommend keeping or changing the threshold. Record the measurements here and revise the risk or requirement if warranted.

See `RISK-BASELINE-DRIFT`, `REQ-BASELINE`.
