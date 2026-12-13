---
title: Validate task dotenv files before expanding them
status: draft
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
---

Batch preparation expands variables before checking for unsafe references. Publish checking landed in 9b550c2. Vault leakage remains separate in nxr-gcknzm.

- [ ] Use one preparation path for single and batched tasks, baseline collection and publishing. Read each file once, preserve the ambient values and check before expansion.
- [ ] Exercise the guarded recursion from nxr-vwpjg2 with `B=x$B` and `VALUE=${NX_FORKED_TASK_EXECUTOR:+$B z}`. Require a diagnostic before expansion or Cargo execution.
- [ ] Preserve root unloading, variable origins and task identity. A refused publish task must block dependents while unrelated crates in the batch can proceed. Check dry runs too.
- [ ] Run the dotenv suites in the CI environment. Check that diagnostics distinguish `--batch=false` for Nx tasks from `NX_BATCH_MODE=false` for publishing.

See `REQ-BATCHING`, `REQ-RELEASE`.
