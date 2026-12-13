---
title: Warn when a lint task checks a dependency with ignored Clippy settings
status: done
type: bug
discovered_from: nxr-1q35mj
created_at: 2026-12-13T19:08:28Z
closed_at: 2026-12-13T20:30:29Z
---

Review of nxr-1q35mj found that changing the threshold in an ignored rust/crates/model/.clippy.toml left api:lint's key unchanged. Cargo checks model when linting api. The hit passed and a fresh run failed with "too many arguments". Graph creation warned, but the api task itself did not.

- [x] Reproduce the hit and fresh failure with the real hasher and Cargo. Include a transitive consumer, an unrelated project and an explicit CLIPPY_CONF_DIR.
- [x] Check which dependency kinds and commands lint the dependency. Warn affected lint tasks without duplicating the graph message. Preserve the existing key policy and rustfmt scope.
- [x] Verify replay on hits and explain how dependent lint tasks inherit the risk.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

## Summary of Changes

Graph discovery now assigns one Clippy warning per uncovered file to the lint tasks that can use it in the same workspace. Normal and build paths carry it transitively. Only the linted member's dev dependencies add warnings with allTargets. The executor checks the effective option for both batch and single tasks. Cache inputs, covered symlinks and rustfmt scope stay unchanged. See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

On 57091b6, lowering the ignored model/.clippy.toml threshold from 5 to 2 kept the real Nx keys for api:lint and client:lint unchanged. Both hits passed without another Cargo call. Forced runs failed with "too many arguments". The graph warned once but api:lint printed no warning. Both tasks now print one warning and replay it on a hit. Unrelated codegen:lint, api:check and an explicit CLIPPY_CONF_DIR stayed quiet.

Cargo 1.100.1 probes with cargo clippy -p api --all-targets failed on normal, build and dev dependencies. Dropping --all-targets skipped the dev dependency. Linting client skipped api's dev dependency. Cargo skipped a build dependency without a build script and ran no Clippy checks for dependencies outside the workspace. cargo check --all-targets, cargo build and cargo test passed for api. Propagating every Nx edge would warn unaffected tasks.

Passed berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand separately for clippy-conf-dir.spec.ts (24 tests) and rustfmt-config.spec.ts (14 tests). Passed berth pnpm nx run-many -t build lint --parallel=1, pnpm nx format:check --all, pnpm mara --no-daemon schema validate, pnpm mara --no-daemon project validate and pnpm zban check. CI on the pull request covers the full unit and end-to-end suites.

Review verified direct and transitive warning replay in both modes. The warning can miss a consumer when the only path between workspace members passes through a nonmember. The guide now explains this limit and how to rerun lint without cache reuse. Deferred draft nxr-04acsg records the reproduction. Formatting, Mara schema and project validation, and zban passed for this documentation change.
