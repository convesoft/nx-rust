---
title: Report Cargo test failures consistently with progress and denied warnings
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-e4wynf
  - nxr-tj16cn
discovered_from: nxr-w1qhmx
created_at: 2026-11-22T16:11:09Z
---

Cargo can prefix errors with a progress bar and a carriage return. Stripping every prefix lets test output imitate Cargo. Whole-workspace doctests can also lose the cause when warnings stop the step.

- [ ] In the workspace-tests fixture, break crate d outside the selected group. Run through Nx with `CARGO_TERM_PROGRESS_WHEN=always` and `CARGO_TERM_PROGRESS_WIDTH=80`. Check crate attribution and a lookalike line from a test.
- [ ] Reproduce a warning compiled only by the workspace doctest step. Check the denial message on stable Cargo and the behavior on 1.91, which ignores the setting.
- [ ] Share matching and stopped-step reporting where the formats agree. Check failed-target lists, outside members and JSON consumers against the examples in nxr-e4wynf. Preserve intentional differences and avoid repeated parsing.

See `REQ-BATCHING`, `REQ-DOCTESTS`.
