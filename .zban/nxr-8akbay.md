---
title: Warn when Clippy or rustfmt reads configuration Nx cannot see
status: draft
type: task
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-d5d0w5
discovered_from: nxr-rpcfg4
created_at: 2026-11-22T11:54:12Z
---

The maintainer approved the Clippy warning after rc.2, tagged at 3e7964d. A rustfmt file under a crate can also be invisible to Nx when an ignore rule hides the user configuration folder.

- [ ] With `CLIPPY_CONF_DIR` unset, test both Clippy filenames above the repository. Respect nearer configuration and explicit overrides.
- [ ] Set `HOME` or `XDG_CONFIG_HOME` inside an ignored crate folder. Check visibility before suppressing the rustfmt warning. Test visible files too.
- [ ] Name the selected file and explain the cache risk accurately for both locations. Verify warning replay and the key behavior in nxr-q03kc7.

See `REQ-DIAGNOSTICS`, `REQ-INPUT-FILES`, `RISK-HOST-ENVIRONMENT`.
