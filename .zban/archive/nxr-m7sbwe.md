---
title: Measure and reduce test time without losing coverage
status: cancelled
type: epic
priority: low
related:
  - nxr-0tspwj
  - nxr-8w86jt
  - nxr-9knrkq
  - nxr-a02kx3
  - nxr-awzrc2
  - nxr-dhkje9
  - nxr-ewef4y
  - nxr-f0syca
  - nxr-jkm0dm
  - nxr-k25hhh
  - nxr-m8qb0j
  - nxr-n6bd9r
created_at: 2026-11-21T20:30:37Z
closed_at: 2026-12-15T09:15:43Z
---

The estimates at 54adf17 predate CI sharding in f615df1. The archived child issues suggest experiments. Choose the work from current measurements. Confirm timing with the maintainer. This is outside the 1.0 release gate.

- [ ] Measure uncached unit runs and the slowest CI shard. Record the revision, toolchains, optional tools, worker count and run times.
- [ ] Start with the largest measured cost. Compare equivalent cases across the hash, daemon, batching, configuration, graph, release and artifact suites.
- [ ] Keep real Nx and Cargo checks at each distinct boundary. Preserve daemon, worker, output-style and toolchain differences, including dynamic-legacy. Move `@mara verifies` with the checks.
- [ ] Temporarily break the behavior that each removed group covered. Confirm a remaining test fails, then revert the experiment.
- [ ] Compare equivalent runs and report time and coverage changes. Run unit and end-to-end checks sequentially.

See `GOAL-FAST-FEEDBACK`, `GOAL-TRUSTED-CACHE`.

## Reasons for Cancelling

The maintainer chose a different approach in 23fbe64 after the experiments in 1fa92e0. The suite dropped tests and accepted a reduction in coverage. That supersedes this proposal to preserve every case. All 13 children are closed. See nxr-7z1c0y and nxr-1afp5c for the checks and tradeoffs.
