---
title: Decide whether to cache a leftover feature-gated binary
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-hh3kwy
created_at: 2026-11-21T21:03:14Z
---

Cargo leaves an earlier executable in place when its required feature is disabled. Nx can store it in a later build’s cache entry. The guide documents the limit. The earlier review of all-cache-hit collisions did not decide this case.

- [ ] In a disposable fixture, give `pa` a second binary named `extra` requiring the feature `extra`. With the daemon off, run `cargo build --features extra` then a cold `nx run pa:build` without the feature. Clear the fixture output directory and repeat the Nx build.
- [ ] Confirm whether the restore returns both binaries. Decide with the maintainer whether to keep the limit or store only reported artifacts. Protect Cargo-owned files and update the guidance and tests for any change.

See `GOAL-TRUSTED-CACHE`, `REQ-CACHE-OUTPUTS`.
