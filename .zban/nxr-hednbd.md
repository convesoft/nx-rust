---
title: Warn when a lint task checks a dependency with ignored Clippy settings
status: todo
type: bug
discovered_from: nxr-1q35mj
created_at: 2026-12-13T19:08:28Z
---

Review of nxr-1q35mj found that changing the threshold in an ignored rust/crates/model/.clippy.toml left api:lint's key unchanged. Cargo checks model when linting api. The hit passed and a fresh run failed with "too many arguments". Graph creation warned, but the api task itself did not.

- [ ] Reproduce the hit and fresh failure with the real hasher and Cargo. Include a transitive consumer, an unrelated project and an explicit CLIPPY_CONF_DIR.
- [ ] Check which dependency kinds and commands lint the dependency. Warn affected lint tasks without duplicating the graph message. Preserve the existing key policy and rustfmt scope.
- [ ] Verify replay on hits and explain how dependent lint tasks inherit the risk.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.
