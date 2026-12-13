---
title: Recognize plugin aliases in a real .nx/installation workspace
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-e32xh4
discovered_from: nxr-gtxq18
created_at: 2026-11-20T13:24:33Z
---

The bridge loads Nx from `.nx/installation`, but some plugin identity checks resolve aliases from the root only. Stand-in packages cannot exercise the Nx wrapper, graph worker and hasher together.

- [ ] Resolve aliases from the installation first and fall back to the repository root. Check overlap detection, target defaults and plugin package identity.
- [ ] Create a fixture with real Nx and the plugin installed only under `.nx/installation`. Run the wrapper, create the graph and verify a repeated build hits the cache.
- [ ] Cover aliases in both plugin modes and retain the root-installation cases.

See `REQ-COMPATIBILITY`, `REQ-INFERRED-PROJECTS`, `REQ-TARGET-DEFAULT-GUARD`.
