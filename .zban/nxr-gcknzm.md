---
title: Check whether vault variables leak into unrelated Cargo tasks
status: draft
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-4sr6hd
created_at: 2026-11-20T15:36:17Z
---

With `DOTENV_KEY` set, dotenv 16.4.7 writes raw vault variables into the parent environment before decryption. Refusing the vault task does not isolate a later task. The pre-expansion guard in nxr-es2rrj cannot undo a write by Nx itself.

- [ ] Use a dummy `DOTENV_VAULT_TEST` in the indep crate’s `.env.test.vault` in batch-groups. Check presence in breakable alone and in both task orders with batching on, off and serial. Never log the value.
- [ ] Compare the Nx parent and batch environments. Ask the maintainer whether to filter vault variables, refuse the run or document the limit. Record the decision and cover any fix across invocation modes.

See `REQ-BATCHING`.
