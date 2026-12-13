---
title: Show subprocess output when a test status assertion fails
status: done
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-cq1cx1
created_at: 2026-11-15T12:14:12Z
closed_at: 2026-12-13T19:55:51Z
---

Many unit and end-to-end tests match `output: expect.any(String)`. A failed status check can hide the diagnostic the test needed.

- [x] Find the status assertions in both suites and use `expectStatus` or an equivalent helper. Keep assertions about specific output.
- [x] Induce one failure to confirm Jest displays the output, undo it and run each affected suite.

See `REQ-DIAGNOSTICS`.

## Summary of Changes

Both suites now report captured output on an unexpected exit status. Jest could replace the diagnostic with `Any<String>` in an object comparison. The shared `expectStatus` helper also accepts raw spawn results and checks for a nonzero exit. Specific output checks and Mara markers remain in place. Three tests use a direct Jest comparison that includes output on failure to satisfy the assertion lint rule.

I temporarily expected status 2 from `nx show projects` in `cargo-directories.spec.ts`. Jest printed status 0, the warning about rust/target and the instruction to add /rust/target/ to .gitignore. I restored the expectation and the spec passed.

Each of the 61 changed unit specs passed with `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand`, one file at a time. The unchanged symlink hash check in `rustfmt-config.spec.ts` failed once and passed on an unchanged rerun. CI on this pull request covers the complete unit and end-to-end suites.

`pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed.
