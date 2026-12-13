---
title: Prevent cyclic dotenv references from hiding batch-dependent command overrides
status: in-progress
type: bug
priority: high
discovered_from: nxr-655hz6
created_at: 2026-12-13T20:03:57Z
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
- [ ] Bound the cycle check, preserve literal overrides and document any conservative refusals.
- [ ] Verify Cargo runs, generated cases, recursion guards, build, lint, formatting, Mara and zban. Run the full suites in PR CI.

## Reproduction on a84deac

Nx 24.0.6 produced different values for all three cases. With the file above in `rust/crates/indep/.env.test` of the batch-groups fixture, a Rust integration test asserted `assert_eq!(std::env::var("V").unwrap(), r"q\x x")`. With W set as above, `nx run indep:test --batch=false` passed. The same task with `--batch` reused that success. With `--batch --skip-nx-cache` it failed with `left: "q\\xtrue x"`. This confirms reuse of a test result. The test read V at run time.

Tracing the static check showed that Y cached false while S was still open. The override reused that false after S found the escaped dollar. Retrying incomplete entries still let the single task through for two overrides because Nx had removed the backslash. Treat an open cycle as a possible escape and keep each key and context bounded. A cycle of 5,000 command variables also exceeded the JavaScript call stack.
