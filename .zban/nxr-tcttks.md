---
title: Isolate nextest timeout fixtures from host thread settings
status: draft
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-d0t9vm
created_at: 2026-11-19T07:58:53Z
---

In `nextest-runs.spec.ts`, the global timeout and interrupt cases rely on crate `a` running before crate `b`. An inherited `NEXTEST_TEST_THREADS=4` overrides the fixture’s single-thread profile and lets b finish early.

- [ ] Remove or override the variable for these cases. Run both with the host variable set to 4 and again with it unset. Check the result for the crate whose tests never ran.

See `REQ-BATCHING`.
