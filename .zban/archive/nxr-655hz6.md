---
title: Match single and batch dotenv checks for escaped dollars in command overrides
status: done
type: bug
discovered_from: nxr-es2rrj
created_at: 2026-12-13T18:53:42Z
closed_at: 2026-12-13T19:39:41Z
---

Review of nxr-es2rrj on Nx 24.0.6 found a batch-only refusal. Put these definitions in `crates/a/.env` and set `K` in the command environment to the literal value `\$ $A`.

```dotenv
K=plain
V=${K}
A=$C
C=1
```

The batch checks the raw override and refuses `V` via `K`. The single executor sees the value after Nx has removed the backslash and accepts it. The check used to accept both. The original override produced no wrong cache hit.

- [x] Add the example to the fixed cases in `dotenv-equivalence.spec.ts` and compare both the verdict and the Cargo environment with Nx's own loader.
- [x] Reconcile the verdicts without expanding unsafe task definitions in the batch or changing command precedence. Retain the guarded recursion tests for both Cargo and publishing.
- [x] Check the adjacent escaped-dollar and unbraced-reference cases with the installed dotenv-expand and document any necessary conservative refusal.

- [x] Reject nested escaped references that can expose run-dependent values in single and batch tasks.

See `REQ-BATCHING`, `REQ-RELEASE` and `REQ-DIAGNOSTICS`.

## Summary of Changes

With the command override `K=\$ $A`, both modes accept the literal dollar and give Cargo `K=$ $A` and `V=$ 1`. The space prevents the first dollar from starting a reference. Nx still gives the command precedence over the file.

On 7ca1a50 this no-override file let Nx reuse a successful single test for a batch that failed without the cache.

```dotenv
K=\$ $B
V=${K} $A
A=x$NX_FORKED_TASK_
B=\$AEXECUTOR
```

The installed loader replaced the earlier escaped copy of `$A` introduced through `K` and `B`. Cargo saw a different `V` in the batch because the replacement read `NX_FORKED_TASK_EXECUTOR`. The static walk now carries possible escaped copies forward through nested substitutions, including a trailing backslash that escapes the next dollar. A single flag for the whole walk wrongly combined file and command alternatives. Each alternative now starts with the same preceding text.

The same single, cached batch and uncached batch runs now refuse `V` before Cargo. Removing `$` from `refStartChar` made the case with `V=\$${B}EXECUTOR $A` and `B=A` fail. The guide explains conservative refusals. Nx can still strip a backslash from a command override before the single executor sees it. A batch checks the raw override before expansion. This preserves REQ-BATCHING, REQ-RELEASE and REQ-DIAGNOSTICS under GOAL-TRUSTED-CACHE.

All 64 tests passed one file at a time with `env -u CLAUDECODE -u CLAUDE_CODE -u AI_AGENT -u CODEX_THREAD_ID CI=true GITHUB_ACTIONS=true berth pnpm nx test nx-rust --testPathPatterns=test/<file>.spec.ts --skip-nx-cache --runInBand` for dotenv-equivalence, dotenv-check, task-dotenv-layer and dotenv-runs. The same 64 tests passed in a private merge with main at 3f886c9, including #123. Both modes agreed on all 2,500 seeds. The 712 accepted cases gave Cargo identical environments. Both modes refused 1,788, including four additional conservative refusals. The Cargo and publish recursion guards passed. Publishing used only the local test registry.

Passed `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.
