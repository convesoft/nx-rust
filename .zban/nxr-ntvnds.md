---
title: Check runtime input failures that can produce repeatable keys
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-aqgka5
created_at: 2026-11-20T16:16:40Z
---

The normal failure fallback varies the value. The review of nxr-aqgka5 found four cases where Nx can still see the same key or stop hashing.

- [ ] Kill the outer shell before its fallback and check repeated empty output.
- [ ] Compare invalid UTF-8 in the task environment with raw bytes on stdout or stderr under C and C.UTF-8. See d329fa9 and b080a4f.
- [ ] Test repeated process IDs in fresh namespaces without readable `/dev/urandom` or `date`.
- [ ] Check a `CARGO_PROFILE_*` name that Cargo sees but dash drops as an invalid shell identifier.
- [ ] Record actual hashes and failures for each case. Agree which need a fix and verify those through Nx’s hasher.

See `GOAL-TRUSTED-CACHE`, `REQ-ENV-ALLOWLIST`.
