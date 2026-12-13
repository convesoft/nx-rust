---
title: Detect stale lint results when the Nx daemon misses changes behind a file symlink
status: in-progress
type: bug
priority: high
discovered_from: nxr-1q35mj
created_at: 2026-12-13T19:20:04Z
---

Review on Nx 24.0.6 with NX_DAEMON=true found a stale api:lint hit after lowering the threshold behind a visible .clippy.toml symlink. The cached run passed without calling Cargo. A fresh run failed with "too many arguments". This happened with visible, ignored and external targets. A regular .clippy.toml invalidated the cache. With the daemon off, changing the link target changed the key.

An ignored file link can also point to a file already in the crate's inputs. The crate gets a warning even when editing that target changes its key. A rustfmt user file linked into an input folder can do the same.

- [x] Reproduce the daemon case with a warm cache and real Cargo. Compare Clippy and rustfmt, link paths and targets, daemon on and off, and a regular-file control.
- [ ] Prevent silent stale reuse or warn where the daemon cannot follow an edit. Check explicit CLIPPY_CONF_DIR and account for targets hashed through the crate or a dependency.
- [ ] Verify visible, ignored and external targets. Check nested ownership, linked directories, task output and the guide.

See GOAL-TRUSTED-CACHE, REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

- [ ] Verify that an ignored config link to an independently hashed target stays quiet for its owner and dependents, while unrelated targets still warn.
