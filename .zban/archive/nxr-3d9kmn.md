---
title: Resolve same-name dependencies from separate Git repositories
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-k64tm5
created_at: 2026-11-16T16:34:58Z
closed_at: 2026-12-13T16:06:58Z
---

Cargo can omit the commit fragment from a package reference while keeping it on the package entry. Literal matching leaves the digest task unable to find the dependency.

- [x] In `lockfile-digest.spec.ts`, use `cargo generate-lockfile` with two local repositories providing `x 0.1.0`, aliasing one as `g`.
- [x] Resolve the sources without the reference fragment while keeping the resolved commit in the digest. Verify an update to either repository changes the appropriate key.

See `REQ-EXTERNAL-DEPS`, `ADR-LOCKFILE-TASK`.

## Summary of Changes

Matched fragmentless Git references against the repository and query while preserving the full resolved source in each digest. Format 3 leaves `#` in branch names unescaped. The first implementation rejected `fix#1` and confused `stable` with `stable#1`. Matching up to the last `#` fixed both regression cases. Explicit commits still require an exact match. An ambiguous reference fails.

Cargo 1.100.1 generated the two-repository lockfile that failed with “matches no entry” before the fix. Advancing either commit alone changed the digest. Under Hakari, the Nx test keys changed for the corresponding consumer and api, and stayed stable for the other consumer and codegen.

Passed `pnpm nx test nx-rust --testPathPatterns=lockfile-digest.spec.ts` (33 tests), `pnpm nx test nx-rust --testPathPatterns=lockfile-keys.spec.ts` (19 tests), `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. CI on the pull request covers the full unit and end-to-end suites.
