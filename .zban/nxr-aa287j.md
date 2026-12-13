---
title: Use the same build outputs for collision checks and test restores
status: in-progress
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-jsd437
discovered_from: nxr-e2z8sz
created_at: 2026-11-21T18:45:16Z
---

The same-folder refusal and test-batch restoration interpret resolved outputs differently. Two builds can share an exclusion without sharing a file, or name the same output in different ways.

- [ ] Test both callers with exclusions, trailing separators, the repository root, absolute paths inside it and Nx globs. Verify disjoint builds still run.
- [ ] Decide whether an uncached writer participates in the refusal. Record the decision and cover it in both callers.
- [ ] For identical directory outputs, report that directory. For inferred files, keep reporting the profile folder. Check both messages.

See `ADR-STAGED-BUILDS`, `REQ-BATCHING`, `REQ-DIAGNOSTICS`.
