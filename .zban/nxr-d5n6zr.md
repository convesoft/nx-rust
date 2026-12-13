---
title: Check whether napi CLI dependencies affect cached artifacts
status: draft
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-tv3r95
created_at: 2026-11-16T17:05:24Z
---

The runtime input tracks the CLI version resolved from the crate. A JS lockfile can change a CLI dependency without changing that version.

- [ ] Hold `@napi-rs/cli` fixed and vary a transitive dependency. Compare the generated types, bindings and real Nx hashes.
- [ ] Decide whether to use `externalDependencies` when Nx has the package node. Check the fallback where it does not. Record the evidence and any change to the contract.

See `REQ-ARTIFACT-CACHE`, `RISK-NAPI-TOOLING`.
