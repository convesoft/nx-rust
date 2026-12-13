---
title: Cover external dependencies of every workspace member
status: draft
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-enw1pg
discovered_from: nxr-j8mj18
created_at: 2026-11-15T15:40:23Z
---

In nxr-j8mj18 an excluded member used a local `[patch]` fork. Changing its requested features broke workspace tests without changing a hash. Direct path dependencies already include members without Nx projects.

- [ ] Under `workspace-build` and `cargo`, account for redirections through `[patch]`, `[replace]` and `paths` even when only an excluded or ignored member uses them.
- [ ] Use the real Nx hasher to verify the change reaches every affected key. Include a direct path dependency as a control.
- [ ] For dependencies outside the repository or hidden by ignore rules, agree which other affected members need a warning. Test the recipients and the remedy.

See `REQ-INPUT-FILES`, `REQ-DIAGNOSTICS`, `ADR-WORKSPACE-FEATURES`.
