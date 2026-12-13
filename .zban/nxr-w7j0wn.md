---
title: Check Linux nextest linking for napi crates
status: draft
type: task
priority: deferred
tags:
  - spike
  - backlog
created_at: 2026-11-12T18:20:01Z
---

The Linux Cargo tests at c48a27ef used the `napi-addons` fixture with napi 3.16.2 and napi-sys 3.4.1. Both the workspace and addon-a passed with default `dyn-symbols`. The macOS comparison belongs to nxr-wfzc23.

- [ ] Run nextest against the same napi fixture on Linux. Record versions, features and any difference from `cargo test`.
- [ ] If linking needs a flag, decide whether the plugin should supply it. Record the result here and revise the risk as needed.

See `RISK-NAPI-TOOLING`, `ADR-CI-LINUX-ONLY`.
