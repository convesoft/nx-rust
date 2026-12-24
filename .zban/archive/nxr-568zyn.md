---
title: Keep each nextest run's JUnit report at a stable path per group
status: done
type: feature
created_at: 2026-12-24T10:21:39Z
closed_at: 2026-12-24T10:31:49Z
---

Goal: after `nx run-many -t test`, a workspace can read the JUnit report of every nextest run, so a tool such as `mara results read` can account for all tests that ran.

Context: the executor runs one `cargo nextest run` per group of crates. Its tool configuration (`writeToolConfiguration` in `nx-rust/src/executors/nextest.ts`) points `profile.default.junit.path` at a temporary folder, and the repository's own `.config/nextest.toml` takes precedence. A repository that sets `[profile.default.junit] path = "junit.xml"` therefore gets one `target/nextest/default/junit.xml` that every group replaces. Without that setting the report stays in the plugin's temporary folder.

Observed in convesoft/mara at 0.4.1-rc.3 with @convesoft/nx-rust 1.0.0-rc.3 and cargo-nextest 0.9.152: `NX_RUST_TEST_MODE=full nx run-many -t test` ran two groups, 285 and 777 tests. Afterwards the file held only the 777 cases of the `mara` crate. Mara tracks its side as mara-d9dqxh.

- [x] Each group's report survives the run at a documented path that names the group or its crates
- [x] A result restored from the Nx cache restores its report, or the documentation says it does not
- [x] A repository that sets its own `junit.path` keeps working, and the documentation says which file holds which group's cases
- [x] `nx-rust/docs/testing.mara.md` describes the paths

## Summary of Changes

Each nextest run's report is split into one file per crate, `<artifact directory>/nx-rust/junit/<crate>.xml`, and the file is a declared output of the crate's `test`, so a cache hit restores it. Files are per crate and not per group because a group's crates depend on what the cache holds (`ADR-CRATE-TEST-REPORTS`, `REQ-TEST-REPORTS`). Runs of a single crate, also with `--test` or `--batch=false`, keep a report as well.

- An artifact directory outside the repository gets the reports, but Nx cannot store them there.
- A repository's own `junit.path` still wins: nextest writes that one file, which holds the last group's cases, and the plugin keeps none. convesoft/mara has to remove its setting to get every crate's report.
- Where affected mode selects no test, the report has no cases, so that a cache hit replaces an older report. Found in review.
- The profile that the run uses decides: a named profile inherits the plugin's path unless it, or the default profile, sets `junit.path`.
- The path is that of the artifact directory in the project graph. A directory that only a task's `.env` moves, or an unwatched Cargo configuration under a running daemon, does not move the reports; testing.mara.md says so. Failing such test tasks, as `build` does, was rejected because they work today.
- Verbose output leaves the plugin's temporary `--tool-config-file` out of the printed nextest command, so that the line can be pasted.

Checks: `pnpm nx run-many -t build lint test`, `pnpm nx e2e nx-rust-e2e`, `pnpm nx format:check --all`, `pnpm mara schema validate`, `pnpm mara project validate`, `pnpm zban check`.
