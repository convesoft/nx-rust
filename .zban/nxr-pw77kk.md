---
title: Restore wasm libraries and detect shared build records
status: draft
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-z8cn3b
discovered_from: nxr-0ap8n4
created_at: 2026-11-16T20:48:18Z
---

An ordinary `build` for `wasm32-unknown-unknown` emits `<name>.wasm` and `<name>.d` for a `cdylib`. Native library names miss both. The separate `wasm-build` target stages its own library since 4bf2195.

- [ ] Build a wasm library through `targetTriple`, remove the artifact and verify a cache hit restores it. Check native builds still restore their own files.
- [ ] Put a same-named binary from a second crate in the same artifact directory. Detect the shared unprefixed dependency record and avoid attributing it to the wrong crate.

See `REQ-CACHE-OUTPUTS`, `REQ-BUILD-INPUT-CHECK`.
