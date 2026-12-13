---
title: Diagnose an unsupported Cargo selected by a task
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-sefq12
created_at: 2026-11-14T16:39:08Z
closed_at: 2026-12-13T18:00:23Z
---

Graph creation can use a supported Cargo while a crate’s `.env` selects an older one through `RUSTUP_TOOLCHAIN`. Checking metadata shape alone can leave a misleading package ID error.

- [x] Reproduce the mismatch with a task toolchain below 1.91 and a supported graph toolchain. Check both single and batched tasks.
- [x] Check the task’s actual Cargo version before execution. Report the detected version, the minimum and the setting that selected it. Verify 1.91 still works.

See `REQ-COMPATIBILITY`, `REQ-DIAGNOSTICS`.

## Summary of Changes

Graph creation can read a workspace with a different Cargo from the one a crate selects in its .env. With graph Cargo 1.100.0 and RUSTUP_TOOLCHAIN=1.90.0, both a single check and a two-crate batch ran successfully before this fix. Cargo 1.81.0 rejected the manifest and the plugin reported a package ID problem instead.

The task now checks its own metadata before it uses the package IDs. A report with build_directory needs no version query. Otherwise the task asks cargo --version in its own folder and environment. For commands without a member report and for Cargo manifest errors, it probes an explicit RUSTUP_TOOLCHAIN. A group shares the probe. Each affected task names the version, minimum, selector and remedy. Reading the selector as a version would miss toolchain aliases. REQ-COMPATIBILITY and REQ-DIAGNOSTICS already cover this behavior.

Replayed the built plugin in subfolder-workspace with a private rustup home. Ran nx run-many -t check -p model --batch=false --skip-nx-cache and the same command with -p model,testkit --batch=true. Both modes rejected 1.81.0 and 1.90.0 before cargo check with one version query each. Both ran 1.91.0 with no version query. Repeated fmt-check with 1.90.0 and 1.91.0. Only 1.91.0 ran cargo fmt.

Four new cases failed before the fix. Serial berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand passed for compatibility.spec.ts, shared-names.spec.ts and coverage-baseline.spec.ts. The shared-names fixture needed CARGO_HOME unset so its own value took effect. The coverage suite skipped cases that need cargo-nextest, which was absent.

Passed pnpm nx run-many -t build lint, pnpm nx format:check --all, pnpm mara --no-daemon schema validate, pnpm mara --no-daemon project validate and pnpm zban check. PR CI covers the full unit and end-to-end suites under the local memory constraint.
