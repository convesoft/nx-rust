---
title: Check whether a hidden path changes discovery errors behind a visible patch
status: done
type: bug
discovered_from: nxr-0wwh04
created_at: 2026-12-13T19:34:12Z
closed_at: 2026-12-15T09:29:02Z
---

Review of #132 found that a visible other using a [patch] for parser fails graph creation when parser depends by path on lexer and lexer's workspace lists a missing member. Adding an excluded lib with a direct path to lexer changes the failure to a warning and leaves tasks uncached. Discovery visits the workspace-only path first.

- [x] Reproduce with and without the excluded lib and check whether traversal order changes the result.
- [x] Check the fatal error policy across redirections under REQ-DIAGNOSTICS. Keep cache protection for all affected keys under REQ-INPUT-FILES wherever discovery continues.

## Summary of Changes

The compiled plugin failed on the path from patched parser to lexer until an excluded member reached lexer first. The same failure disappeared when the excluded member reached parser first. Cargo checked both workspaces offline. Discovery now uses the graph's existing test for possible redirection consumers. It follows paths behind replacements that projects can use before it reads workspace-only paths. REQ-DIAGNOSTICS and the caching guide describe the policy under REQ-INPUT-FILES.

Changing the order alone left cached targets when a failed redirection marked the folder visited before a direct workspace-only dependency. Discovery lets that later path apply its own policy and emits one warning. If only a hidden member uses the patch, its unreported path dependencies also disable caching.

All 75 tests in workspace-inputs, discovery and redirections passed with `berth --exclusive pnpm nx test nx-rust --testPathPatterns='(workspace-inputs|discovery|redirections)\.spec\.ts$' --runInBand --skip-nx-cache`. With the rebuilt plugin, `nx show project app --json` failed on the visible patch path with and without the hidden consumer, even with a failed lexer patch first. The missing, invalid and duplicate cases still warned and bypassed the cache for hidden consumers. Their visible controls stayed fatal. Build, lint, `pnpm nx format:check --all`, Mara schema and project validation, and `pnpm zban check` passed.

Integrated verification on Linux with Nx 24.0.6 and Cargo 1.100.1 passed. `pnpm nx run-many -t build lint test` passed 1,168 tests with 43 skipped. `pnpm nx e2e nx-rust-e2e` passed all 23 tests. Formatting, Mara schema and project validation, and zban checks passed.
