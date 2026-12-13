---
title: Validate task dotenv files before expanding them
status: done
type: task
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-c63t0r
  - nxr-vwpjg2
  - nxr-gcknzm
discovered_from: nxr-e2z8sz
created_at: 2026-11-21T18:45:27Z
closed_at: 2026-12-13T18:41:39Z
---

Batch preparation expands variables before checking for unsafe references. Publish checking landed in 9b550c2. Vault leakage remains separate in nxr-gcknzm.

- [x] Use one preparation path for single and batched tasks, baseline collection and publishing. Read each file once, preserve the ambient values and check before expansion.
- [x] Exercise the guarded recursion from nxr-vwpjg2 with `B=x$B` and `VALUE=${NX_FORKED_TASK_EXECUTOR:+$B z}`. Require a diagnostic before expansion or Cargo execution.
- [x] Preserve root unloading, variable origins and task identity. A refused publish task must block dependents while unrelated crates in the batch can proceed. Check dry runs too.
- [x] Run the dotenv suites in the CI environment. Check that diagnostics distinguish `--batch=false` for Nx tasks from `NX_BATCH_MODE=false` for publishing.

See `REQ-BATCHING`, `REQ-RELEASE`.

## Summary of Changes

Nx starts a batch with NX_FORKED_TASK_EXECUTOR set. Expanding the task files before checking them let that variable select the recursive branch in nxr-vwpjg2. The regression fixture intercepted the installed dotenv-expand in the fork before it could exhaust memory. On cae79df the guard reported `Error: expanded the guarded file in the fork` in Cargo and publish batches (2 failed, 2 passed). After the fix all four tests in dotenv-runs.spec.ts passed, with task and file diagnostics and no refused Cargo operation.

Single, batch, baseline and publish preparation now share one read of each file per task. The plugin unloads matching root values, checks references against command overrides, then expands copies of the checked definitions in a batch. Calling Nx's file loader again could expand different content. Checking only the raw values also missed references exposed when Nx unescapes dollars. The second check on the expanded copy matched Nx in all 2,500 seeded cases (716 accepted, 1,784 refused). Publishing retains raw values and origins by task ID. A refused pub-core blocked pub-tool while pub-plain still ran its dry run.

Updated REQ-BATCHING and REQ-RELEASE. Verified REQ-BASELINE, REQ-DIAGNOSTICS, REQ-COMPATIBILITY and ADR-TASK-NAME-VARIABLES. The diagnostics direct Nx users to `--batch=false` and publish users to `NX_BATCH_MODE=false`.

Passed one file at a time with `env -u CLAUDECODE -u CLAUDE_CODE -u AI_AGENT -u CODEX_THREAD_ID CI=true GITHUB_ACTIONS=true berth pnpm nx test nx-rust --testPathPatterns=<file>.spec.ts --skip-nx-cache --runInBand` for dotenv-runs, dotenv-check, dotenv-equivalence, task-dotenv-layer, nx-bridge, compatibility, batch-runs, release-publish-dry-run and release-publish. Cargo 1.91 used a private rustup home. Publish tests used only the local fixture registry.

Passed `berth pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

Review confirmed the guard runs before the batch expands task definitions. An additional command override containing an escaped dollar exposed a conservative batch-only refusal outside the seeded cases. Filed nxr-655hz6 with the exact input and required controls.
