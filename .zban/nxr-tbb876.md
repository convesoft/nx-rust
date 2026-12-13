---
title: Use the Cargo workspace root for manifests inside CARGO_HOME
status: in-progress
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-gp1awx
created_at: 2026-11-20T13:58:37Z
---

Set `CARGO_HOME=root/home` and list `home/crate` as a workspace member. Direct metadata for the crate can report a standalone package while `ComputationReports` reuses the parent report.

- [x] Reproduce on stable Cargo and 1.91. Compare the graph with metadata requested for each manifest.
- [ ] Reuse reports only where the roots agree or document an agreed limit. Check metadata call counts in ordinary workspaces.

See `REQ-MULTI-WORKSPACE`, `ADR-NO-METADATA-CACHE`.
