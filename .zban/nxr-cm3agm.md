---
title: Protect cached files when a negated output group matches only a path suffix
status: draft
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-7nz991
created_at: 2026-12-13T23:49:41Z
---

Nx 24.0.6 can restore a file that a root-relative exclusion removes when a second exclusion matches only a suffix of the path. Review reproduced this on the base of nxr-7nz991 and on its branch. The workspace-name shortcut in that change is separate.

With the resolved outputs `["..config/target", "!..config/target/debug/pa", "!debug/!(pa)"]`, NxCache.put stores `..config/target/debug/pa` and copyFilesFromCache replaces a peer's bytes. The plugin checks the negated group against root-relative candidates and misses that suffix. A build can then overwrite the restored binary and a test batch can omit it from the files it keeps.

- [ ] Reproduce the suffix and absolute group cases through Nx output interpolation, storage and restore under physical and linked roots.
- [ ] Compare sharedBuildFolders and filesToKeep with Nx for these cases and controls where the file stays excluded.
- [ ] Protect restored files without weakening the controls for ordinary exclusions and custom globs. Verify ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.
