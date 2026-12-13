---
title: Restore macOS checks when runners are available
status: draft
type: task
priority: deferred
tags:
  - infra
discovered_from: nxr-cavb4c
created_at: 2026-11-12T19:25:14Z
---

Wait for the maintainer to confirm macOS runner availability before changing CI.

- [ ] Run the unit and end-to-end suites on macOS while preserving the required Linux check names. Include Cargo and nextest runs for a napi crate.
- [ ] Fix or file failures and record the green workflow run. Revise the Linux-only decision and macOS risk when coverage justifies it.
- [ ] Update setup and verification guidance, both READMEs and AGENTS.md to match the verified coverage.

See `ADR-CI-LINUX-ONLY`, `REQ-COMPATIBILITY`, `RISK-MACOS-UNVERIFIED`.
