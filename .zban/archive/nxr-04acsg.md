---
title: Carry Clippy warnings through a path crate outside the workspace
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-hednbd
created_at: 2026-12-13T20:40:13Z
closed_at: 2026-12-15T09:25:04Z
---

Review of #139 at 66b9f4a found a missed warning when two workspace members are connected only through a crate excluded from the Cargo workspace. In the chain `client → mid → model`, both endpoints are members and `mid` is a path dependency outside the membership list. This differs from a workspace member hidden from Nx.

With an ignored `model/.clippy.toml`, lowering the argument threshold left the consumer's lint key unchanged. Its cache hit passed with no task warning. A fresh lint and plain Cargo Clippy failed with "too many arguments". The warning traversal follows only the members listed by `cargo metadata --no-deps`.

- [x] Reproduce the stale hit and fresh failure with a nonmember between two members. Check a consumer in another workspace as a negative control.
- [x] Determine how to follow the path back into the workspace while preserving build and dev dependency rules and the existing cache key policy.
- [x] Verify one warning per affected task on fresh and cached runs, one per file at graph creation and no warning for unrelated consumers. Update the guide.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

## Summary of Changes

Discovery already reads the path crate's Cargo metadata. Clippy now follows those path dependencies across workspace boundaries and assigns each warning only to members of the workspace that selected the file. Following only member reports missed the path through mid. Warning every consumer would also warn other workspaces. The guide and REQ-INPUT-FILES now describe this distinction. REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT still apply. The cache key policy is unchanged.

With the built plugin, lowering the ignored model/.clippy.toml threshold from 5 to 2 left client:lint green on a hit. Forced lint and plain cargo clippy failed with "too many arguments". Before the fix only the graph warned. After the fix the task also warned once on each fresh run and replayed the warning on the hit. An outside consumer of the same mid crate received no task warning. A build dependency warned only with a build script. A dev dependency warned only for the linted crate with allTargets enabled.

The regression failed with zero task warnings before the fix. All 10 tests passed with berth --exclusive pnpm nx test nx-rust --testPathPatterns=clippy-conf-dir.spec.ts --runInBand --skip-nx-cache. The test checks the real Nx keys, Cargo calls, graph and task warning counts, and unrelated consumers. Passed berth pnpm nx run-many -t build lint --parallel=1, pnpm nx format:check --all, pnpm mara --no-daemon schema validate, pnpm mara --no-daemon project validate and pnpm zban check.

Integrated verification on Linux with Nx 24.0.6 and Cargo 1.100.1 passed. `pnpm nx run-many -t build lint test` passed 1,168 tests with 43 skipped. `pnpm nx e2e nx-rust-e2e` passed all 23 tests. Formatting, Mara schema and project validation, and zban checks passed.
