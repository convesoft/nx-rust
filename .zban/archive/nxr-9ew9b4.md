---
title: Report Cargo test failures consistently with progress and denied warnings
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-e4wynf
  - nxr-tj16cn
discovered_from: nxr-w1qhmx
created_at: 2026-11-22T16:11:09Z
closed_at: 2026-12-13T17:34:31Z
---

Cargo can prefix errors with a progress bar and a carriage return. Stripping every prefix lets test output imitate Cargo. Whole-workspace doctests can also lose the cause when warnings stop the step.

- [x] In the workspace-tests fixture, break crate d outside the selected group. Run through Nx with `CARGO_TERM_PROGRESS_WHEN=always` and `CARGO_TERM_PROGRESS_WIDTH=80`. Check crate attribution and a lookalike line from a test.
- [x] Reproduce a warning compiled only by the workspace doctest step. Check the denial message on stable Cargo and the behavior on 1.91, which ignores the setting.
- [x] Share matching and stopped-step reporting where the formats agree. Check failed-target lists, outside members and JSON consumers against the examples in nxr-e4wynf. Preserve intentional differences and avoid repeated parsing.

See `REQ-BATCHING`, `REQ-DOCTESTS`.

## Summary of Changes

Cargo progress can precede a compiler diagnostic or JSON message. Recognize its Building bars there and leave test headers and closing lists alone. Share the stopped-step explanation and closing-list checks, resolve nested members once per step and reuse parsed compile messages for warnings, staging and library files. Reject empty failure lists and non-doctest entries in doctest lists.

On the base, Nx reported that no crate was named when d's build script failed, and lost a warning introduced after the test binaries compiled. With progress forced at width 80, both selected tasks now name d as outside the selection. A fake Running header printed after a carriage return stays with a. Both unit tests pass before stable Cargo 1.100.1 stops the doctest step and both tasks show d's warning and CARGO_BUILD_WARNINGS. Cargo 1.91.0 ignores the setting and runs the doctests.

Ran `pnpm nx test nx-rust --testPathPatterns=test/<file>.spec.ts --skip-nx-cache --runInBand` serially for group-run, test-steps, stage, nextest-steps, denied-warnings, denied-warnings-tests, workspace-build, napi-build and wasm-build. On stable, 141 passed and six wasm package builds skipped because wasm-bindgen 0.2.130 and the wasm target were absent. All 12 denied-warnings-tests also passed with Cargo 1.91.0 in a private rustup home.

Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. CI on the pull request covers the full unit and end-to-end suites under the local memory constraint.

After review, captured Cargo 1.100.1 progress from an eight-crate check at widths 50, 51, 52, 53 and 80. A trailing space at 51 and a truncated label at 52 hid the failed crate and JSON messages. Both diagnostic cases and the combined JSON case failed before the change. All 20 test-steps and 16 group-run tests passed serially under CI settings after the fix. For group-run, used --reporters=summary because the default Jest reporter in --runInBand wraps stderr.write without forwarding the callback and times out a batch test. Build, lint, formatting, Mara schema and project validation and zban checks passed.

The second review captured the ASCII label `:...` with CARGO_TERM_UNICODE=false at width 54. One diagnostic and one JSON test failed with that prefix on the previous matcher. All 21 test-steps and 16 group-run tests passed under the same CI settings after the fix, along with build, lint, formatting, Mara schema and project validation, and zban checks.
