---
title: Keep the coverage baseline when cargo-affected stores nothing
status: done
type: bug
created_at: 2026-12-24T18:52:06Z
closed_at: 2026-12-24T19:09:24Z
---

Goal: a `coverage-baseline` refresh that cargo-affected ends with an error before it stores anything leaves the previous baseline usable.

Context: `collectBaseline` (`nx-rust/src/executors/coverage-baseline.ts`) removes `target/affected/nx-rust-context.json` before each collection and writes it only after a success (`REQ-BASELINE`). Reported from convesoft/mara on 2026-12-24 with 1.0.0-rc.5 and cargo-affected at c21ef98: after a commit that changes no Rust code, `collect --diff` runs only the six tests that never yield coverage. It exits with "refusing to overwrite stored coverage" and leaves the database as it was. The record is gone, so affected runs take the full suite and the next refresh collects everything.

cargo-affected gives every error of its own the exit status 1, and nextest's failing tests exit with 100. Its message is the only thing that names this refusal, so the plugin compares the database instead.

Out of scope: `collect --diff` succeeding when nothing new is stored, and merging the readable profiles of a test. Both belong to cargo-affected.

- [x] Reproduce with the real cargo-affected
- [x] The previous record returns after such an error, and the next affected run selects tests
- [x] A failing test that ends with nextest's status, a stopped collection, a changed database and a full collection still leave no record
- [x] `REQ-BASELINE` and the CI page describe it

## Summary of Changes

- After a failed `collect --diff` the plugin writes the previous record back where cargo-affected exits with 1 and the database (`coverage.db` and its `-wal`) holds the same bytes as before. The target still fails, with a message that says the baseline stays.
- The record is still removed before the collection, so a run that is killed leaves none.
- This includes a failing test where no test's coverage could be read: cargo-affected then exits with 1 and stores nothing, so the earlier data is unchanged.
- Rejected: matching cargo-affected's message, which needs the output of the tests captured and depends on its wording.
- In a Cargo workspace below the top of its repository, a commit without changed files still needs a full collection (`ADR-AFFECTED-BASELINE-CONTEXT`).
- Updated REQ-BASELINE, ADR-AFFECTED-BASELINE-CONTEXT and the CI page.

Checks: the new test in `affected-coverage.spec.ts` failed before the fix and passes with cargo-affected 0.4.1 and at c21ef98. `pnpm nx run-many -t build lint`, the unit suite in two shards with cargo-affected 0.4.1 and llvm-tools (1243 passed, 10 skipped), `pnpm nx format:check --all`, Mara schema and project validation, `zban check`. CI on the pull request covers the final head.
