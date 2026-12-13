---
title: Warn when Clippy or rustfmt reads configuration Nx cannot see
status: done
type: task
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-d5d0w5
discovered_from: nxr-rpcfg4
created_at: 2026-11-22T11:54:12Z
closed_at: 2026-12-13T18:12:23Z
---

The maintainer approved the Clippy warning after rc.2, tagged at 3e7964d. A rustfmt file under a crate can also be invisible to Nx when an ignore rule hides the user configuration folder.

- [x] With `CLIPPY_CONF_DIR` unset, test both Clippy filenames above the repository. Respect nearer configuration and explicit overrides.
- [x] Set `HOME` or `XDG_CONFIG_HOME` inside an ignored crate folder. Check visibility before suppressing the rustfmt warning. Test visible files too.
- [x] Name the selected file and explain the cache risk accurately for both locations. Verify warning replay and the key behavior in nxr-q03kc7.

See `REQ-DIAGNOSTICS`, `REQ-INPUT-FILES`, `RISK-HOST-ENVIRONMENT`.

## Summary of Changes

Graph creation and the affected lint tasks name the nearest Clippy file above the repository. A nearer file, CLIPPY_CONF_DIR or Cargo's [env] prevents that warning. For rustfmt, graph creation now checks Nx visibility before it skips a crate that contains the user file. Updated the guides, REQ-INPUT-FILES and RISK-HOST-ENVIRONMENT. Tests cover REQ-DIAGNOSTICS. Kept the approved warning approach in nxr-rpcfg4. Explicit Clippy overrides already have a runtime input.

On the base, both Clippy names lacked a graph warning and an ignored HOME changed rustfmt output without a task warning. Cargo 1.100.1 confirmed that Clippy prefers .clippy.toml when both names exist. With the fix, the lint key stayed unchanged and a hit replayed the warning after removal. A fmt-check hit omitted the new warning under both .gitignore and .nxignore. A fresh check warned and failed. A visible user file changed its own crate's key.

Passed serial `berth pnpm nx test nx-rust --testPathPatterns=test/<file> --skip-nx-cache --runInBand` under CI settings for clippy-conf-dir.spec.ts (10), rustfmt-config.spec.ts (7), the unhashed Cargo configuration group in warnings.spec.ts (6) and the lockfile dependency group in target-defaults.spec.ts (3). Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate`, `pnpm zban check` and guide link checks. Pull request CI covers the full unit and end-to-end suites.

After review, a looping clippy.toml link in the crate reproduced a missing warning. Clippy applied the ancestor's threshold and failed on three arguments, but Nx did not name the file. The lookup now skips failed Clippy candidates. A direct rustfmt probe stopped at the same loop, so rustfmt still stops. The warning qualifies the risk for a task-only CLIPPY_CONF_DIR override. All 11 Clippy and 7 rustfmt tests passed, as did build, lint, formatting, Mara schema and project validation and zban. A nearer ignored file and nested project ownership are tracked in nxr-1q35mj.

A second review reproduced a task-only override in .env.lint. The warning now makes the file selection conditional on CLIPPY_CONF_DIR as well. The new test failed on the old wording. The task passed at the override's threshold of five despite an ancestor threshold of two, then failed after lowering only the override threshold to two. All 12 Clippy tests passed along with build, lint, formatting, Mara validation and zban checks.
