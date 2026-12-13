---
title: Handle paths beginning with two dots inside the repository
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
blocked_by:
  - nxr-aa287j
discovered_from: nxr-e2z8sz
created_at: 2026-11-21T18:45:34Z
---

Several containment tests reject `..config` as though it were a parent path. Others disagree about roots, symlinks or separators. Coordinate with nxr-aa287j before changing output checks.

- [ ] Cover `..config`, actual parent traversal, equivalent roots, separators and symlinks. Check kept files, caching and both rustfmt configuration checks.
- [ ] Use shared helpers where callers need the same semantics. Preserve the distinction between resolved files and lexical paths. Record each behavior change and verify keys and restores.

See `REQ-INPUT-FILES`, `REQ-CACHE-OUTPUTS`.
