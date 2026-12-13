---
title: Use the Cargo workspace root for manifests inside CARGO_HOME
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-gp1awx
created_at: 2026-11-20T13:58:37Z
closed_at: 2026-12-13T17:11:11Z
---

Set `CARGO_HOME=root/home` and list `home/crate` as a workspace member. Direct metadata for the crate can report a standalone package while `ComputationReports` reuses the parent report.

- [x] Reproduce on stable Cargo and 1.91. Compare the graph with metadata requested for each manifest.
- [x] Reuse reports only where the roots agree or document an agreed limit. Check metadata call counts in ordinary workspaces.

See `REQ-MULTI-WORKSPACE`, `ADR-NO-METADATA-CACHE`.

## Summary of Changes

Discovery checks the workspace root before it claims a member across Cargo home or reuses another manifest's report. The entry overlap check and the search for other entries' workspaces use the same membership test. Workspace-wide tasks still see the full Cargo report. ComputationReports shares each `cargo locate-project --workspace` result by manifest and working directory for one computation. This preserves REQ-MULTI-WORKSPACE and ADR-NO-METADATA-CACHE.

On Cargo 1.100.1 and 1.91.0, direct metadata listed home/crate in the parent and reported home/crate as the crate's own root. Before the fix Nx gave it Cargo.toml. After the fix Nx gave it home/crate/Cargo.toml, with one metadata request at each root. The ordinary control still made one request total. Excluding every crate below Cargo home would lose members with explicit package.workspace pointers. Relative CARGO_HOME also produced different roots on the two versions, so Cargo resolves those cases.

Checks passed on Linux with a private rustup home for 1.91.0. Ran `pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` separately for computation-reports.spec.ts, discovery.spec.ts and plugin-entries.spec.ts on each version. Before review, stable passed 51 tests and 1.91.0 passed 54. The discovery suite adds three path-dependency cases when the pinned 1.91.0 toolchain is available. On stable, graph.spec.ts passed 57 and vendored-sources.spec.ts passed 13. A separate built-plugin check compared discovery and report reuse with direct metadata for every manifest on both versions.

`pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. Pull request CI covers the full unit and end-to-end suites because of local memory limits.

Review found that a failed workspace lookup was reported as `cargo metadata`. The new regression reproduced the wrong command when Cargo home itself contains a workspace that omits the crate. Discovery now reports `cargo locate-project` and retains Cargo's explanation. After this change, 57 tests passed on stable across discovery (28), computation-reports (12), plugin-entries (12) and missing-toolchain (5). Build, lint, formatting, Mara schema and project validation and zban checks were repeated.
