---
title: After 1.0, evaluate Rust formatting through nx format
status: cancelled
type: task
priority: deferred
tags:
  - spike
discovered_from: nxr-vwr8wk
created_at: 2026-11-12T19:14:27Z
closed_at: 2026-12-15T09:19:43Z
---

The maintainer requested this investigation on 12 November. Nx 24.0.6 filters out Rust files before Prettier sees them. A plain Prettier plugin worked in the experiment at c48a27ef. In v1 use `fmt` and `fmt-check`.

- [ ] Check whether newer Nx versions pass plugin extensions through the filter or expose a formatter hook.
- [ ] If support is missing, ask before drafting an upstream proposal for the maintainer to file.
- [ ] Decide with the maintainer how to handle crate editions, per-folder toolchains and oxfmt workspaces. Record a decline here or seek approval for a draft requirement and decision before implementation.

See `ADR-V1-SCOPE`.

## Reasons for Cancelling

The maintainer chose to cancel optional work. ADR-V1-SCOPE leaves Rust formatting through `nx format` outside v1. Keep `fmt` and `fmt-check`. No upstream proposal is planned.
