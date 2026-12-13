---
title: Handle incomplete dependency workspaces reached only through an excluded member
status: todo
type: bug
discovered_from: nxr-s1nna8
created_at: 2026-12-13T18:57:14Z
---

Review of nxr-s1nna8 on Nx 24.0.6 found a workspace where `cargo check --offline --workspace` succeeds but Nx graph creation fails. Only an excluded member uses a local path dependency. The dependency is the root of another Cargo workspace with a missing member. Reading that dependency's own metadata fails. Discovery now reaches that path even when Nx has no project for the consumer. A visible consumer already caused this failure.

- [ ] Reproduce the graph failure and successful Cargo check using an excluded member, a visible control and an ignored member. Check each feature strategy.
- [ ] Compare the failure policy with other missing metadata cases. Protect every affected cache key if lookup fails, including transitive paths and workspace docs. A folder alone can miss changed inputs behind the dependency.
- [ ] Align the diagnostic and guidance with the chosen behavior, verifying that a broken project cannot disappear from the graph silently.

See `REQ-DIAGNOSTICS`, `REQ-INPUT-FILES`, `ADR-WORKSPACE-FEATURES` and `GOAL-TRUSTED-CACHE`.
