---
title: Protect cached files when a negated output group matches only a path suffix
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-7nz991
created_at: 2026-12-13T23:49:41Z
closed_at: 2026-12-15T09:21:33Z
---

Nx 24.0.6 can restore a file that a root-relative exclusion removes when a second exclusion matches only a suffix of the path. Review reproduced this on the base of nxr-7nz991 and on its branch. The workspace-name shortcut in that change is separate.

With the resolved outputs `["..config/target", "!..config/target/debug/pa", "!debug/!(pa)"]`, NxCache.put stores `..config/target/debug/pa` and copyFilesFromCache replaces a peer's bytes. The plugin checks the negated group against root-relative candidates and misses that suffix. A build can then overwrite the restored binary and a test batch can omit it from the files it keeps.

- [x] Reproduce the suffix and absolute group cases through Nx output interpolation, storage and restore under physical and linked roots.
- [x] Compare sharedBuildFolders and filesToKeep with Nx for these cases and controls where the file stays excluded.
- [x] Protect restored files without weakening the controls for ordinary exclusions and custom globs. Verify ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.

## Summary of Changes

Match relative exclusions containing a negated group against suffixes of the candidate path. Nx 24.0.6 interpolated `!debug/!(pa)` alongside `!..config/target/debug/pa`, stored `pa`, and restored its bytes over a peer. Under physical and linked roots, `sharedBuildFolders` and `filesToKeep` both missed the file before the change and both protected it afterward. The `!(pb)` and unrelated-folder controls stayed excluded. For an absolute group under the written root, Nx stored the file without restoring it. Both checks still protect the stored file under ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.

The regression failed before the fix. All 29 tests in `kept-files.spec.ts` and `stage.spec.ts` passed after it. `verify.cjs cache` restored the original executable without rebuilding and rebuilt it after a dependency edit. Passed `pnpm nx run-many -t build lint test` with 1,118 tests passed and 43 skipped, `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e` with 23 passed, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate`, and `pnpm zban check`.
