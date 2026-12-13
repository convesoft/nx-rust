---
title: Prevent cyclic dotenv references from hiding batch-dependent command overrides
status: done
type: bug
priority: high
discovered_from: nxr-655hz6
created_at: 2026-12-13T20:03:57Z
closed_at: 2026-12-13T20:11:23Z
---

Single and batch Cargo tasks must agree on every accepted dotenv value. Review of #129 found that both modes can accept different values when a command override references a cycle.

With NX_LOAD_DOT_ENV_FILES=true, set W to the literal `$Y $A` in the command environment and put these lines in the project .env file.

```dotenv
V=${W}
W=$S
Y=$S
S=${Q:-$Y}\$AEXECUTOR
Q=q
A=x$NX_FORKED_TASK_
```

The single task accepts `V=q\x x` and the batch accepts `V=q\xtrue x`. A Rust test that reads V can get a wrong cached result. See GOAL-TRUSTED-CACHE, REQ-BATCHING, REQ-RELEASE and REQ-DIAGNOSTICS.

## Done when

- [x] Reproduce with Nx's loader and cover the single, empty and two override cases.
- [x] Bound the cycle check, preserve literal overrides and document any conservative refusals.
- [x] Verify Cargo runs, generated cases, recursion guards, build, lint, formatting, Mara and zban. Run the full suites in PR CI.

## Reproduction on a84deac

Nx 24.0.6 produced different values for all three cases. With the file above in `rust/crates/indep/.env.test` of the batch-groups fixture, a Rust integration test asserted `assert_eq!(std::env::var("V").unwrap(), r"q\x x")`. With W set as above, `nx run indep:test --batch=false` passed. The same task with `--batch` reused that success. With `--batch --skip-nx-cache` it failed with `left: "q\\xtrue x"`. This confirms reuse of a test result. The test read V at run time.

Tracing the static check showed that Y cached false while S was still open. The override reused that false after S found the escaped dollar. Retrying incomplete entries still let the single task through for two overrides because Nx had removed the backslash. Treat an open cycle as a possible escape and keep each key and context bounded. A cycle of 5,000 command variables also exceeded the JavaScript call stack.

## Summary of Changes

The check now treats a return to an open key as a possible escape. Each key and context is checked once per root. An explicit stack avoids recursion through long chains. The guide explains why even a cycle without an escape can cause a refusal. Retrying incomplete entries missed the single task with two overrides. This change keeps GOAL-TRUSTED-CACHE, REQ-BATCHING, REQ-RELEASE and REQ-DIAGNOSTICS.

Before the fix, the loader comparison failed with `"V": "q\\x x"` alone and `"V": "q\\xtrue x"` in the batch. The long cycle failed with `RangeError: Maximum call stack size exceeded`. Both tests passed after the fix. Single, cached and uncached batch commands in the Rust reproduction now all report `expands V (via W)` with no Cargo task calls. With `A=x${NX_FORKED_TASK_}`, Rust read `q\xEXECUTOR x` in both modes. The literal override from #129 gave Rust `$ 1` in both.

On top of bf89fc7, 66 tests passed across dotenv-check, dotenv-equivalence, task-dotenv-layer and dotenv-runs. Each ran separately with `env -u CLAUDECODE -u CLAUDE_CODE -u AI_AGENT -u CODEX_THREAD_ID CI=true GITHUB_ACTIONS=true berth pnpm nx test nx-rust --testPathPatterns=test/<file>.spec.ts --skip-nx-cache --runInBand`. Both modes refused all three unsafe examples and agreed on all 2,500 generated cases. The 712 accepted cases gave Cargo identical environments. The 5,000-key cycle, dense graph and Cargo and publish recursion guards passed. Publishing checks used a local registry only.

Passed `berth pnpm nx run-many -t build lint --parallel=1 --output-style=static`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

After merging #136 from main, the 21 Clippy and 66 dotenv tests passed, including the ignored configuration target case from CI. Build, lint, formatting, Mara schema and project validation, and zban passed. Review confirmed that both modes reject all three unsafe examples before Cargo. A safe RUSTFLAGS self-reference can also trigger a refusal. A private Nx loader probe confirmed that bracing ROOT in the PREFIX definition works with and without a command override in piped, file and terminal modes. Draft nxr-wxdgtk records the example and diagnostic for separate work.
