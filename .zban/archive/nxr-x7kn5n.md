---
title: Reject optional Hakari dependencies that leave features ununified
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-k64tm5
created_at: 2026-11-16T17:57:33Z
closed_at: 2026-12-13T17:48:32Z
---

With cargo-hakari 0.9.39, a and b requested features f1 and f2 from x. Both declared an optional, disabled `workspace-hack`. The host was listed and both Hakari checks passed. Building a alone produced f1. Building both produced f1 and f2 under the same key for a.

- [x] Reproduce with real Nx and Cargo. Check `generate --diff`, `manage-deps --dry-run`, a single build, a combined build and a restore.
- [x] Require the hack dependency to be active for all supported feature selections. Otherwise fall back to `workspace-build` and name the member in the warning. Test both outcomes.

See `REQ-STABLE-FEATURES`, `RISK-HAKARI-GAPS`.

## Summary of Changes

Graph creation now uses workspace-build and names the member and manifest when a declared hack dependency can be inactive. A required normal dependency for every platform keeps hakari. A missing declaration still fails the uncached drift check. Updated the execution guide under REQ-STABLE-FEATURES, ADR-WORKSPACE-FEATURES and RISK-HAKARI-GAPS.

With Nx 24.0.6, Cargo 1.100.1 and the CI archive of cargo-hakari 0.9.39, both `cargo hakari generate --diff` and `cargo hakari manage-deps --dry-run` exited 0 for disabled optional dependencies. They also accepted target-only dependencies. Enabling the optional dependency by default did not cover `--no-default-features`.

Before the fix, a printed `f1` alone and `f1 f2` with b under the same Nx key. Deleting a and restoring it from the local cache brought back `f1`. After the fix all three runs printed `f1 f2`. The required-dependency control kept per-package selection and printed `f1 f2` in all three runs.

Ran `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` serially. Two new graph cases failed before the fix. Afterward hakari-graph.spec.ts passed 38 of 38 and hakari-runs.spec.ts passed 14 with one non-host test skipped because musl was unavailable. `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. PR CI covers the full unit and end-to-end suites.
