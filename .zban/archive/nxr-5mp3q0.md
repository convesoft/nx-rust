---
title: Check graph failures for invalid or duplicate members in an excluded consumer's dependency workspace
status: done
type: bug
discovered_from: nxr-0wwh04
created_at: 2026-12-13T19:34:12Z
closed_at: 2026-12-15T09:23:27Z
---

Review of #132 found that graph creation fails at 0d8ad01 and dc101c1 when only an excluded lib uses a path dependency parser and parser's own workspace has invalid TOML in a member or two packages with the same name. The consuming workspace passes `cargo check --offline --workspace`. Graph creation succeeded before #122 at 20364e1.

- [x] Reproduce both failures and compare them with the missing member case in nxr-0wwh04.
- [x] Decide which errors should stop discovery under REQ-DIAGNOSTICS. Check visible consumers and protect all affected keys under REQ-INPUT-FILES if discovery continues.

## Summary of Changes

Cargo 1.100.1 checked the consuming workspace offline in all six cases. With the built plugin, Nx 24.0.6 failed on invalid TOML and duplicate packages behind an excluded member. The missing member case already warned. Cargo prints the TOML error before the member error and reports duplicate names separately. Discovery now recognizes both diagnostics only for workspace inputs. All three hidden cases warn and disable caching. All three visible controls still fail graph creation. Updated REQ-DIAGNOSTICS and the caching guide under REQ-INPUT-FILES.

Four new cases failed before the fix. All 36 tests passed with `berth --exclusive pnpm nx test nx-rust --testPathPatterns=workspace-inputs.spec.ts --skip-nx-cache --runInBand`. They cover ignored and excluded consumers, workspace docs, artifacts, formatting and the Hakari fallback. Repeated the six compiled-plugin checks with `nx show project app --json`. Build, lint, `pnpm nx format:check --all`, Mara schema and project validation, and `pnpm zban check` passed.

Integrated verification on Linux with Nx 24.0.6 and Cargo 1.100.1 passed. `pnpm nx run-many -t build lint test` passed 1,168 tests with 43 skipped. `pnpm nx e2e nx-rust-e2e` passed all 23 tests. Formatting, Mara schema and project validation, and zban checks passed.
