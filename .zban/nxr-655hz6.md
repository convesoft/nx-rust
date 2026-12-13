---
title: Match single and batch dotenv checks for escaped dollars in command overrides
status: todo
type: bug
discovered_from: nxr-es2rrj
created_at: 2026-12-13T18:53:42Z
---

Review of nxr-es2rrj on Nx 24.0.6 found a batch-only refusal. Put these definitions in `crates/a/.env` and set `K` in the command environment to the literal value `\$ $A`.

```dotenv
K=plain
V=${K}
A=$C
C=1
```

The batch checks the raw override and refuses `V` via `K`. The single executor sees the value after Nx has removed the backslash and accepts it. The check used to accept both. No wrong cached result was observed.

- [ ] Add the example to the fixed cases in `dotenv-equivalence.spec.ts` and compare both the verdict and the Cargo environment with Nx's own loader.
- [ ] Reconcile the verdicts without expanding unsafe task definitions in the batch or changing command precedence. Retain the guarded recursion tests for both Cargo and publishing.
- [ ] Check the adjacent escaped-dollar and unbraced-reference cases with the installed dotenv-expand and document any necessary conservative refusal.

See `REQ-BATCHING`, `REQ-RELEASE` and `REQ-DIAGNOSTICS`.
