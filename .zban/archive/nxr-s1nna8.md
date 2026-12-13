---
title: Cover external dependencies of every workspace member
status: done
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-enw1pg
discovered_from: nxr-j8mj18
created_at: 2026-11-15T15:40:23Z
closed_at: 2026-12-13T18:33:15Z
---

In nxr-j8mj18 an excluded member used a local `[patch]` fork. Changing its requested features broke workspace tests without changing a hash. Direct path dependencies already include members without Nx projects.

- [x] Under `workspace-build` and `cargo`, account for redirections through `[patch]`, `[replace]` and `paths` even when only an excluded or ignored member uses them.
- [x] Use the real Nx hasher to verify the change reaches every affected key. Include a direct path dependency as a control.
- [x] For dependencies outside the repository or hidden by ignore rules, agree which other affected members need a warning. Test the recipients and the remedy.

See `REQ-INPUT-FILES`, `REQ-DIAGNOSTICS`, `ADR-WORKSPACE-FEATURES`.

## Hash scope

REQ-INPUT-FILES and ADR-WORKSPACE-FEATURES already cover all members. Use the Cargo report for workspace inputs and keep the Nx project list for edges. Check the visible folders, transitive path dependencies and declared commands of forks reached only by members without projects. The maintainer chose to warn every affected member and group duplicates during graph creation.

## Summary of Changes

Discovery follows path dependencies from all Cargo members. Redirected crates now contribute workspace inputs even when their only consumer has no project. Only Nx projects produce graph edges. Under `workspace-build` and `cargo`, each affected project carries the same warning for an unseen dependency. Graph creation reports it once per workspace and folder.

On 27be8d9 the real Nx hasher missed changes in 14 of the first 19 cases. For example, `app:build` hashed to 15337996992051573856 both times after an excluded member's patch changed. Direct folders worked, but a transitive path dependency did not. The 35 final workspace cases pass, including changing the feature a fork requests from a member. Every member's digest-reading keys and workspace `doc` change. An unrelated `fmt-check` stays stable. A workspace `runtimeInputs` command covers ignored and out-of-repository files, including `fmt-check`. With no member projects, an explicit runtime input on `doc` works.

Ran `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` serially for workspace-inputs, caching, discovery, redirections and hakari-graph specs. 208 passed and one existing redirections case remains marked todo. Build, lint, typecheck, `nx format:check --all`, Mara schema and project validation with `--no-daemon`, and `zban check` passed. CI on the pull request covers the full unit and end-to-end suites.

After review, a workspace with no member projects gets the alternative of adding a runtime input directly to its doc target. The new warning test failed on the previous wording, then all 36 workspace-input tests passed. Build, lint, formatting, Mara schema and project validation, and zban checks passed. Filed nxr-0wwh04 for incomplete dependency workspaces and nxr-e47422 to check whether changes to ignored member manifests can cause stale sibling builds.
