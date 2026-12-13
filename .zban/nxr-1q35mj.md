---
title: Warn when Nx misses a nearer Clippy or rustfmt configuration file
status: todo
type: bug
tags:
  - backlog
discovered_from: nxr-8akbay
created_at: 2026-12-13T18:22:22Z
---

Review of nxr-8akbay found that a nearer file hidden by .gitignore can still leave lint or fmt-check green on a cache hit when a fresh run fails. The ancestor and per-user warnings do not cover a tool that stops its search at such a file. A visible rustfmt user file owned by a nested crate may also be absent from an outer crate's key. That case needs confirmation.

- [ ] Reproduce the ignored-file cases with real Clippy, rustfmt and the Nx hasher. Check .nxignore too, and compare a nested project's ownership with the outer crate's key.
- [ ] Warn affected crates when the selected configuration is missing from the key. Name the file, the stale-result risk and a remedy. Keep visible, hashed settings quiet.
- [ ] Check the warnings on graph creation, a fresh task and a cache hit. Verify that nearer files and explicit CLIPPY_CONF_DIR retain their precedence.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.
