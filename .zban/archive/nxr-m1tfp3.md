---
title: Decide whether to cache a leftover feature-gated binary
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-hh3kwy
created_at: 2026-11-21T21:03:14Z
closed_at: 2026-12-15T09:20:32Z
---

Cargo leaves an earlier executable in place when its required feature is disabled. Nx can store it in a later build’s cache entry. The guide documents the limit. The earlier review of all-cache-hit collisions did not decide this case.

- [x] In a disposable fixture, give `pa` a second binary named `extra` requiring the feature `extra`. With the daemon off, run `cargo build --features extra` then a cold `nx run pa:build` without the feature. Clear the fixture output directory and repeat the Nx build.
- [x] Confirm whether the restore returns both binaries. Decide with the maintainer whether to keep the limit or store only reported artifacts. Protect Cargo-owned files and update the guidance and tests for any change.

See `GOAL-TRUSTED-CACHE`, `REQ-CACHE-OUTPUTS`.

## Reproduction

On Linux with Nx 24.0.6, Cargo 1.100.1, and the daemon disabled, `cargo build --offline --features extra` produced both binaries. A cold `nx run pa:build` without the feature left both in place. After removing the fixture's entire target directory, a cache hit restored both executables. They printed `plain` and `extra`. This matches the documented limit in the execution guide. The choice of whether to change it remains open.

## Summary of Changes

The maintainer chose to keep the documented limitation and preserve Cargo-owned files. The cold build and cache restore above both returned `pa` and `extra`. Checked the execution guide against the result and reviewed REQ-CACHE-OUTPUTS. The plugin will continue to cache the files present at the declared paths. Consumers should use only the binaries required by their configuration.
