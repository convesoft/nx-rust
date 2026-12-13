---
title: Prevent cache hits from skipping a release upload
status: draft
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-m8evx2
created_at: 2026-11-15T17:06:06Z
---

A crate can override `nx-release-publish` with `cache: true` in `project.json`. After one publish, a run against another default registry can report success without uploading. A cache hit bypasses executor checks.

- [ ] Reproduce with two local registries. Verify the inferred target stays uncached.
- [ ] Reject the override before lookup or upload, including a previously populated cache. Explain how to remove the override. Cover batched and individual publishing.

See `REQ-RELEASE`, `GOAL-TRUSTED-CACHE`.
