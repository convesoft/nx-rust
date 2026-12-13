---
title: Detect stale lint results when the Nx daemon misses changes behind a file symlink
status: done
type: bug
priority: high
discovered_from: nxr-1q35mj
created_at: 2026-12-13T19:20:04Z
closed_at: 2026-12-13T19:52:48Z
---

Review on Nx 24.0.6 with NX_DAEMON=true found a stale api:lint hit after lowering the threshold behind a visible .clippy.toml symlink. The cached run passed without calling Cargo. A fresh run failed with "too many arguments". This happened with visible, ignored and external targets. A regular .clippy.toml invalidated the cache. With the daemon off, changing the link target changed the key.

An ignored file link can also point to a file already in the crate's inputs. The crate gets a warning even when editing that target changes its key. A rustfmt user file linked into an input folder can do the same.

- [x] Reproduce the daemon case with a warm cache and real Cargo. Compare Clippy and rustfmt, link paths and targets, daemon on and off, and a regular-file control.
- [x] Prevent silent stale reuse or warn where the daemon cannot follow an edit. Check explicit CLIPPY_CONF_DIR and account for targets hashed through the crate or a dependency.
- [x] Verify visible, ignored and external targets. Check nested ownership, linked directories, task output and the guide.
- [x] Verify that an ignored config link to an independently hashed target stays quiet for its owner and dependents, while unrelated targets still warn.

See GOAL-TRUSTED-CACHE, REQ-INPUT-FILES, REQ-DIAGNOSTICS and RISK-HOST-ENVIRONMENT.

## Summary of Changes

Nx 24.0.6 reused the hash of a visible link after the target changed. A fresh hash of a newly created link could mask the bug. On 3369749, warm CLI runs of api:lint and api:fmt-check passed without calling Cargo after edits to visible, ignored and external targets, with NX_DAEMON=true and false. Forced runs failed with "too many arguments" and "Diff in". Regular files invalidated both tasks.

Graph discovery now keeps each selected link that enters the crate's inputs. A recorded runtime input hashes the file through the link on each lookup. Nx also gets the visible destination for affected selection. The same 112 fixture task runs on the built plugin with Cargo 1.100.1 kept unchanged hits and reran both tools after each covered edit. An explicit CLIPPY_CONF_DIR also covered an ignored link in both daemon modes.

Ignored links to visible files in the crate or a dependency already invalidated both tasks. They now stay quiet. A rustfmt user link into a nested crate warns the outer crate and skips the owner and its dependent. Ignored links to unrelated files still warn and can restore stale results, as RISK-HOST-ENVIRONMENT describes. The guide and REQ-INPUT-FILES clarify the distinction. REQ-DIAGNOSTICS and GOAL-TRUSTED-CACHE apply. Consumer lint warnings remain in nxr-hednbd.

Five regressions failed on the base. Passed serial `berth pnpm nx test nx-rust --testPathPatterns=test/<file> --skip-nx-cache --runInBand` for clippy-conf-dir.spec.ts (19) and rustfmt-config.spec.ts (14), including linked directories, nested ownership, task output and CLIPPY_CONF_DIR. Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

After review, two warm-daemon regressions on fcefc35 restored a passing lint after changing an ignored link. One destination belonged to a nested non-Cargo Nx project. The other link moved between existing files in the crate. Both tests removed Cargo's target directory before the last run to isolate Nx reuse. The plugin now declares the visible destination and reads through the link whenever it skips the warning. Both cases reran Clippy and failed on the stricter threshold. The original targets selected api in nx affected. An ignored redirect can still require a graph refresh for affected selection. Merged main at bf89fc7 and retained the new subprocess assertions. All 21 Clippy and 14 rustfmt tests passed, including a final rerun of both changed cases. Serial build and lint, formatting, Mara schema and project validation, and zban passed.
