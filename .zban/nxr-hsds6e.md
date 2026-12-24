---
title: Select tests in a nested Cargo workspace with cargo-affected after 0.4.1
status: todo
type: bug
discovered_from: nxr-za2amk
created_at: 2026-12-24T12:11:48Z
---

Goal: a Cargo workspace below the top of its git repository selects tests with cargo-affected builds that hold max-sixty/cargo-affected#170 as well as with 0.4.1.

Context: cargo-affected 0.4.1 reports changed files relative to the Cargo workspace, given the `diff.relative=true` that nx-rust sets (`diffRelativeVariables` in `nx-rust/src/executors/affected.ts`). Upstream commit 4e91850 (#170, unreleased, also reports version 0.4.1) stores and reports paths relative to the git root and pins `diff.relative=false`. `unreportedFiles` and `narrowsWhy` compare workspace-relative paths, so every affected run takes the full suite. The fallback is safe but selects nothing. A workspace at the top of its repository is not affected.

Measured on 2026-12-24 with cargo-affected at c21ef98 on the `affected-tests` fixture: six real-tool tests in `nx-rust/test/affected-coverage.spec.ts` with the workspace in `rust/` run the full suite, "because git names the changed file crates/basics/src/math.rs, which cargo-affected's report does not list". The test with the workspace at the top passes.

- [ ] Accept both path bases without guessing where a path is ambiguous
- [ ] The nested fixture selects the same tests with 0.4.1 and with a build that holds #170
