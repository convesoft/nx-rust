---
title: Handle incomplete dependency workspaces reached only through an excluded member
status: done
type: bug
discovered_from: nxr-s1nna8
created_at: 2026-12-13T18:57:14Z
closed_at: 2026-12-13T19:19:21Z
---

Review of nxr-s1nna8 on Nx 24.0.6 found a workspace where `cargo check --offline --workspace` succeeds but Nx graph creation fails. Only an excluded member uses a local path dependency. The dependency is the root of another Cargo workspace with a missing member. Reading that dependency's own metadata fails. Discovery now reaches that path even when Nx has no project for the consumer. A visible consumer already caused this failure.

- [x] Reproduce the graph failure and successful Cargo check using an excluded member, a visible control and an ignored member. Check each feature strategy.
- [x] Compare the failure policy with other missing metadata cases. Protect every affected cache key if lookup fails, including transitive paths and workspace docs. A folder alone can miss changed inputs behind the dependency.
- [x] Align the diagnostic and guidance with the chosen behavior, verifying that a broken project cannot disappear from the graph silently.

See `REQ-DIAGNOSTICS`, `REQ-INPUT-FILES`, `ADR-WORKSPACE-FEATURES` and `GOAL-TRUSTED-CACHE`.

## Summary of Changes

On b782e8a, `cargo check --offline --workspace` succeeded for all nine combinations of visible, excluded and ignored consumers with workspace-build, cargo and hakari. Nx 24.0.6 failed on all six hidden cases. The dependency's own `cargo metadata --no-deps` tried to load a missing workspace member. Cargo 1.100.1 still compiled lexer outside parser's folder, so hashing parser alone would miss changes.

Discovery follows project paths first, including paths through hidden members. A workspace member load failure on a path needed only for workspace inputs now gives one warning per affected workspace and folder. All affected projects get the warning. Digest targets including doc run uncached, fmt-check stays cacheable, and Nx retains the known folders for affected selection. Hakari falls back to workspace-build. Visible project errors stay fatal. Updated REQ-DIAGNOSTICS and REQ-INPUT-FILES under ADR-WORKSPACE-FEATURES.

After rebasing onto dc101c1, `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` passed serially for workspace-inputs.spec.ts (50), discovery.spec.ts (28) and caching.spec.ts (49). A second `nx run rust:doc` caught a compile error introduced in lexer after a successful run. Controls cover a visible consumer, a project reaching an ignored member, a visible broken manifest and an unrelated workspace.

Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. PR CI covers the full unit and end-to-end suites under the local memory limit. nxr-e47422 remains separate.
