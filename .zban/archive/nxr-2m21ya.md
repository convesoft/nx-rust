---
title: Handle paths beginning with two dots inside the repository
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
blocked_by:
  - nxr-aa287j
discovered_from: nxr-e2z8sz
created_at: 2026-11-21T18:45:34Z
closed_at: 2026-12-13T17:52:46Z
---

Several containment tests reject `..config` as though it were a parent path. Others disagree about roots, symlinks or separators. Coordinate with nxr-aa287j before changing output checks.

- [x] Cover `..config`, actual parent traversal, equivalent roots, separators and symlinks. Check kept files, caching and both rustfmt configuration checks.
- [x] Use shared helpers where callers need the same semantics. Preserve the distinction between resolved files and lexical paths. Record each behavior change and verify keys and restores.

See `REQ-INPUT-FILES`, `REQ-CACHE-OUTPUTS`.

## Summary of Changes

The output matcher from #106, kept-file selection, lockfile manifest inputs and shared artifact warnings treated the prefix `..` as a parent segment. They now use the same test for a full parent segment as both rustfmt checks. The matcher accepts absolute paths under the written or physical repository root and normalizes separators and dot segments. It ignores relative outputs that escape the repository. Nx 24.0.6 matched every in-repository candidate for `!../foo`, so exclusion-only lists retain their implicit inclusion even when all exclusions fall outside. Losing an outside inclusion does not create that implicit inclusion.

Resolving every output would incorrectly match an alias inside the repository to its target. Nx output names stay lexical. Cargo artifact directories, dependency folders and rustfmt files still follow links. The shared artifact warning now shows relative crate paths under `..config`. No rustfmt behavior changed. The linked per-user file changed only its owning crate's fmt-check hash and the other crate still warned.

Before the fix, the lockfile task hash missed a linked manifest edit, a build under `..config` missed a collision and a test batch left an executable that printed `extra`. After the fix the real Nx hasher picked up the edit in both rust:lockfile and lib:check. The executable printed `plain` after the batch and after deletion and an Nx cache restore. Three outside outputs no longer conflict with a root output. These checks cover REQ-INPUT-FILES, REQ-CACHE-OUTPUTS, REQ-DIAGNOSTICS, ADR-STAGED-BUILDS and ADR-TEST-AFTER-BUILD.

Passed serial `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` runs under CI settings for kept-files.spec.ts (25), stage.spec.ts (48), caching.spec.ts (49), rustfmt-config.spec.ts (5) and test-after-build.spec.ts (13). Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites. Intersecting custom globs remain with nxr-42t5ab.
