---
title: Match single and batch dotenv checks for escaped dollars in command overrides
status: done
type: bug
discovered_from: nxr-es2rrj
created_at: 2026-12-13T18:53:42Z
closed_at: 2026-12-13T19:09:10Z
---

Review of nxr-es2rrj on Nx 24.0.6 found a batch-only refusal. Put these definitions in `crates/a/.env` and set `K` in the command environment to the literal value `\$ $A`.

```dotenv
K=plain
V=${K}
A=$C
C=1
```

The batch checks the raw override and refuses `V` via `K`. The single executor sees the value after Nx has removed the backslash and accepts it. The check used to accept both. No wrong cached result was observed.

- [x] Add the example to the fixed cases in `dotenv-equivalence.spec.ts` and compare both the verdict and the Cargo environment with Nx's own loader.
- [x] Reconcile the verdicts without expanding unsafe task definitions in the batch or changing command precedence. Retain the guarded recursion tests for both Cargo and publishing.
- [x] Check the adjacent escaped-dollar and unbraced-reference cases with the installed dotenv-expand and document any necessary conservative refusal.

See `REQ-BATCHING`, `REQ-RELEASE` and `REQ-DIAGNOSTICS`.

## Summary of Changes

On 20364e1 the fixed case failed with `crates/indep/.env.test expands V (via K) through an unbraced $ reference that can join adjacent text`. Nx 24.0.6 accepted the single task. The scanner now treats an escaped dollar as a possible replacement site only when the next character can start a reference or another substitution. The space in `\$ $A` rules that out. Single and batch both accepted the override and gave Cargo `K=$ $A`, `V=$ 1`, `A=1` and `C=1` in the piped, file and terminal cases.

Unescaping the command before validation would hide real replacement sites. With `K=\$AEXECUTOR $A` and `A=x$NX_FORKED_TASK_`, the installed loader gave V different values with NX_FORKED_TASK_EXECUTOR absent and set. The batch still refuses that ambiguity before expansion. The dotenv guide explains how to brace the reference. Command precedence and both checks in taskDotenvLayer are unchanged. Covered REQ-BATCHING, REQ-RELEASE and REQ-DIAGNOSTICS.

All 63 tests passed one file at a time with `env -u CLAUDECODE -u CLAUDE_CODE -u AI_AGENT -u CODEX_THREAD_ID CI=true GITHUB_ACTIONS=true berth pnpm nx test nx-rust --testPathPatterns=test/<file>.spec.ts --skip-nx-cache --runInBand` for dotenv-equivalence, dotenv-check, task-dotenv-layer and dotenv-runs. All 2,500 seeds agreed with Nx (716 accepted, 1,784 refused). A separate check of 936 separator, reference and suffix combinations agreed on all verdicts and the accepted K, V and A values. The recursion guards passed for Cargo and publishing with only the local test registry.

Passed `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.
