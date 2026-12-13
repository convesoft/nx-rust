---
title: Carry Clippy warnings through a path crate outside the workspace
status: draft
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-hednbd
created_at: 2026-12-13T20:40:13Z
---

Review of #139 at 66b9f4a found a missed warning when two workspace members are connected only through a crate excluded from the Cargo workspace. In the chain `client → mid → model`, both endpoints are members and `mid` is a path dependency outside the membership list. This differs from a workspace member hidden from Nx.

With an ignored `model/.clippy.toml`, lowering the argument threshold left the consumer's lint key unchanged. Its cache hit passed with no task warning. A fresh lint and plain Cargo Clippy failed with "too many arguments". The warning traversal follows only the members listed by `cargo metadata --no-deps`.

- [ ] Reproduce the stale hit and fresh failure with a nonmember between two members. Check a consumer in another workspace as a negative control.
- [ ] Determine how to follow the path back into the workspace while preserving build and dev dependency rules and the existing cache key policy.
- [ ] Verify one warning per affected task on fresh and cached runs, one per file at graph creation and no warning for unrelated consumers. Update the guide.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.
