---
title: Compare coverage baselines with the test task environment
status: done
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-d0t9vm
created_at: 2026-11-17T10:07:31Z
closed_at: 2026-12-13T17:42:01Z
---

A variable set only in `.env.test` can cause every affected run to reject a baseline collected in another environment. Moving the variable to `.env` or setting it during collection currently avoids the mismatch.

- [x] Compare a shared value with distinct crate-specific values. Decide which environments collection can safely reproduce.
- [x] Test selection when the contexts match and a full run with an explanation when they differ. Revise the decision if the comparison changes.

See `ADR-AFFECTED-BASELINE-CONTEXT`, `REQ-BASELINE`.

## Summary of Changes

One workspace collection can reproduce a shared value when the collection receives it. It cannot run with two different values for the same variable. Kept ADR-AFFECTED-BASELINE-CONTEXT and REQ-BASELINE unchanged. Recording a test task's value that Cargo never saw could skip tests. The CI guide shows how to pass the shared value.

With cargo-affected 0.4.1 and nextest 0.9.152, changing `triple` ran all 10 fixture tests when only `.env.test` set the declared input. Passing the shared value to collection narrowed the run to 3. With distinct overrides, `app` and `runner` ran all 4 and 2 tests and named the variable. Collecting with `app`'s value let only `app` narrow its run. The regression test covers these context checks for REQ-SELECTION-SAFETY.

Passed locally:

- `pnpm nx test nx-rust --testPathPatterns=affected-coverage.spec.ts --skip-nx-cache --runInBand` (12 passed)
- `pnpm nx test nx-rust --testPathPatterns=coverage-baseline.spec.ts --skip-nx-cache --runInBand` (26 passed)
- `pnpm nx run-many -t build lint --parallel=1` and `pnpm nx format:check --all`
- `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`

CI on this pull request covers the full unit and end-to-end suites.
