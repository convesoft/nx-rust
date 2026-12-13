---
title: Warn when Nx misses a nearer Clippy or rustfmt configuration file
status: done
type: bug
tags:
  - backlog
discovered_from: nxr-8akbay
created_at: 2026-12-13T18:22:22Z
closed_at: 2026-12-13T18:58:37Z
---

Review of nxr-8akbay found that a nearer file hidden by .gitignore can still leave lint or fmt-check green on a cache hit when a fresh run fails. The ancestor and per-user warnings do not cover a tool that stops its search at such a file. A visible rustfmt user file owned by a nested crate may also be absent from an outer crate's key. That case needs confirmation.

- [x] Reproduce the ignored-file cases with real Clippy, rustfmt and the Nx hasher. Check .nxignore too, and compare a nested project's ownership with the outer crate's key.
- [x] Warn affected crates when the selected configuration is missing from the key. Name the file, the stale-result risk and a remedy. Keep visible, hashed settings quiet.
- [x] Check the warnings on graph creation, a fresh task and a cache hit. Verify that nearer files and explicit CLIPPY_CONF_DIR retain their precedence.

See REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

## Summary of Changes

Graph creation checks the nearest file for each crate or rustfmt target against the files Nx sees. Affected tasks repeat the warning. A nested crate and its dependents stay quiet when their keys cover the user file. Updated REQ-INPUT-FILES and RISK-HOST-ENVIRONMENT and tested REQ-DIAGNOSTICS. The warnings and ignored files stay out of the key.

With both .gitignore and .nxignore, lowering the Clippy threshold from five to two or adding a two-space rustfmt file left the real Nx key unchanged. Hits passed without running Cargo. Fresh runs failed on three arguments or a formatting diff. The base missed the warnings. Now a lint hit replays its warning, while a fmt-check hit omits the new task warning even when graph creation prints it. Adding a new Clippy file could also reuse Cargo's prior result, so the test edits an existing file.

A user file in a nested crate changed the owner's and a dependent's fmt-check keys. The outer key stayed unchanged and a fresh check failed. Only the outer crate of those three warns. Tests also cover multiple rustfmt targets, dot-file precedence, CLIPPY_CONF_DIR, a task-only override and a Clippy symlink loop.

Passed serial `berth pnpm nx test nx-rust --testPathPatterns=test/<file> --skip-nx-cache --runInBand` for clippy-conf-dir.spec.ts (14) and rustfmt-config.spec.ts (11) under CI settings. Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

Review found that Nx follows a file symlink for its content but checks visibility at the link. All three new regressions failed before the fix. With the Nx daemon off, edits behind a visible Clippy link to an ignored target and a visible rustfmt link to an external target change the keys and the plugin stays quiet. An ignored Clippy link to a visible target leaves the key unchanged and warns. Only the parent directory is resolved, preserving the XDG folder case. All 16 Clippy and 12 rustfmt tests passed. The separate dependent lint task warning is tracked in nxr-hednbd.

With the Nx 24.0.6 daemon on, a reviewer changed the threshold behind a visible Clippy link. A cache hit passed and a fresh run failed, even with a visible target. A regular file invalidated the cache. The guide now describes the workaround. See nxr-wdj7bz for the stale hit and for warnings where a link target already enters the key through a different path.
