---
title: Reject changes that narrow inferred Rust target coverage
status: draft
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-2vzmt5
discovered_from: nxr-vnb0ph
created_at: 2026-11-15T13:36:48Z
---

Wait for the maintainer to resume this work. On 15 November the maintainer chose a graph error for narrowing `targetDefaults`. The native planner experiment at 2b2d371 and unfinished follow-up bb90deb never landed. See nxr-2vzmt5 for the cases and costs.

- [ ] Reproduce stale hits after a source edit with a negated pattern and a named input containing one. Check narrowed outputs too.
- [ ] Compare what Nx actually hashes in both plugin modes. Cover `dependencies: false`, a dependency redefining `^default`, harmless exclusions and absent inputs.
- [ ] Reject actual losses from defaults or later plugins and identify their source. Preserve deliberate file overrides and harmless changes.
- [ ] Check the executor-wide `production` case for `Cargo.lock`, added graph edges, planner availability and graph time. Record unresolved limits against the risk.

See `REQ-TARGET-DEFAULT-GUARD`, `RISK-GUARD-HASH-PLAN`.
