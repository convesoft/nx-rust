---
title: Check whether vault variables leak into unrelated Cargo tasks
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-4sr6hd
created_at: 2026-11-20T15:36:17Z
closed_at: 2026-12-15T09:26:56Z
---

With `DOTENV_KEY` set, dotenv 16.4.7 writes raw vault variables into the parent environment before decryption. Refusing the vault task does not isolate a later task. The pre-expansion guard in nxr-es2rrj cannot undo a write by Nx itself.

- [x] Use a dummy `DOTENV_VAULT_TEST` in the indep crate’s `.env.test.vault` in batch-groups. Check presence in breakable alone and in both task orders with batching on, off and serial. Never log the value.
- [x] Compare the Nx parent and batch environments. Ask the maintainer whether to filter vault variables, refuse the run or document the limit. Record the decision and cover any fix across invocation modes.

See `REQ-BATCHING`.

## Summary of Changes

The maintainer chose to document the parent-process limit and advise unsetting DOTENV_KEY before Nx starts. Updated the dotenv guide under REQ-BATCHING. The plugin still refuses the affected task. It cannot undo a write by Nx or tell inherited vault names from intentional command variables.

With Nx 24.0.6, dotenv 16.4.7 and the built plugin in batch-groups, a Rust test recorded only the presence of the dummy variable. Ran nx run-many -t test --skip-nx-cache for breakable alone and both orders with indep, each with --batch, --batch=false and --batch=false --parallel=1. The variable was absent in breakable in all nine runs. The six mixed runs refused the vault task. A parent exit probe saw the variable on mixed runs. Calling Nx getTaskSpecificEnv for indep first left the variable in the parent, getEnvVariablesForBatchProcess and a later breakable environment. No values were printed. No isolation guarantee follows from the CLI results.
