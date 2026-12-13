---
title: Restore wasm executables from ordinary binary builds
status: in-progress
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-pw77kk
created_at: 2026-12-13T18:39:43Z
---

Cargo 1.100.0 writes `<name>.wasm` for a binary built with `--target wasm32-unknown-unknown`. The plugin counts that binary as a possible writer when checking a cdylib for collisions. A binary's own ordinary build still declares only the native executable name. See REQ-CACHE-OUTPUTS.

- [x] Reproduce a missing wasm executable after deleting it and repeating a cached binary build with `targetTriple`.
- [ ] Restore the executable without caching the dependency record. Keep native executable restores and collision checks working.
