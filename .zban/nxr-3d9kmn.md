---
title: Resolve same-name dependencies from separate Git repositories
status: draft
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-k64tm5
created_at: 2026-11-16T16:34:58Z
---

Cargo can omit the commit fragment from a package reference while keeping it on the package entry. Literal matching leaves the digest task unable to find the dependency.

- [ ] In `lockfile-digest.spec.ts`, use `cargo generate-lockfile` with two local repositories providing `x 0.1.0`, aliasing one as `g`.
- [ ] Resolve the sources without the reference fragment while keeping the resolved commit in the digest. Verify an update to either repository changes the appropriate key.

See `REQ-EXTERNAL-DEPS`, `ADR-LOCKFILE-TASK`.
