---
title: Measure repeated coverage refreshes on real repository history
status: cancelled
type: task
priority: deferred
tags:
  - spike
  - backlog
discovered_from: nxr-4t05gq
created_at: 2026-12-13T18:10:06Z
closed_at: 2026-12-15T09:19:50Z
---

The controlled history in nxr-4t05gq measured one refresh after a gap. A pipeline that updates coverage on each main commit can retain older records for unchanged tests. Measure that workload before recommending a different default for fullCollectThreshold.

- [ ] Choose a repository with permission to replay its history. Include changes to test names, coverage, dependencies and manifests.
- [ ] Run incremental collection on successive main commits. Record the oldest remaining collection, full refresh frequency, test counts and elapsed time. Compare the default of 100 with an alternative on the same commits.
- [ ] Compare affected selections with fresh coverage and full runs. Investigate missed failures and report the cost of extra tests separately from startup time.

See RISK-BASELINE-DRIFT and REQ-BASELINE. Keep the 1.0 validation criteria separate.

## Reasons for Cancelling

I classified this historical measurement as optional under the maintainer’s instruction to cancel optional work. Keep `fullCollectThreshold` at 100 and the tuning guidance in RISK-BASELINE-DRIFT. This experiment was separate from the real-repository validation required for 1.0.
