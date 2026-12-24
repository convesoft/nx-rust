---
title: Select tests in a nested Cargo workspace with cargo-affected after 0.4.1
status: done
type: bug
discovered_from: nxr-za2amk
created_at: 2026-12-24T12:11:48Z
closed_at: 2026-12-24T13:56:14Z
---

Goal: a Cargo workspace below the top of its git repository selects tests with cargo-affected builds that hold max-sixty/cargo-affected#170 as well as with 0.4.1.

Context: cargo-affected 0.4.1 reports changed files relative to the Cargo workspace, given the `diff.relative=true` that nx-rust sets (`diffRelativeVariables` in `nx-rust/src/executors/affected.ts`). Upstream commit 4e91850 (#170, unreleased, also reports version 0.4.1) stores and reports paths relative to the git root and pins `diff.relative=false`. `unreportedFiles` and `narrowsWhy` compare workspace-relative paths, so every affected run takes the full suite. The fallback is safe but selects nothing. A workspace at the top of its repository is not affected.

Measured on 2026-12-24 with cargo-affected at c21ef98 on the `affected-tests` fixture: six real-tool tests in `nx-rust/test/affected-coverage.spec.ts` with the workspace in `rust/` run the full suite, "because git names the changed file crates/basics/src/math.rs, which cargo-affected's report does not list". The test with the workspace at the top passes.

- [x] Accept both path bases without guessing where a path is ambiguous
- [x] The nested fixture selects the same tests with 0.4.1 and with a build that holds #170

## Summary of Changes

- The plugin reads from the baseline's crate root rows whether its paths start at the Cargo workspace or at the top of the git repository, and compares the report with those paths. A baseline that holds both, or a report that starts elsewhere, gives the full suite.
- The rows are compared with Cargo's targets, and a crate root that is gone with the commit of its collection.
- `coverage-baseline` collects everything in the same two cases, and where tests are due and the changed files do not show the folder. Upstream keeps the old rows when the folder changes, so `--diff` would otherwise mix both, and tests with old rows would never be selected. The old fallback to the full suite had hidden this.
- `executableCoverage` now also narrows in a nested workspace.
- Updated `ADR-AFFECTED-BASELINE-CONTEXT` and the CI page.

"The same tests" holds for a change to a covered function. For a function that no test reaches, builds after 0.4.1 select fewer tests than 0.4.1 by design, also at the top of a repository, and two tests now accept either result.

Checks: `pnpm nx run-many -t build lint test`, `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e`, Mara schema and project validation, `zban check`. The real-tool tests pass with 0.4.1 and with c21ef98. A change of the tool between collections is tested with a stand-in.
