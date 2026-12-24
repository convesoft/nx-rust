---
title: Keep the coverage baseline when cargo-affected stores nothing
status: in-progress
type: bug
created_at: 2026-12-24T18:52:06Z
---

Goal: a `coverage-baseline` refresh that cargo-affected ends with an error before it stores anything leaves the previous baseline usable.

Context: `collectBaseline` (`nx-rust/src/executors/coverage-baseline.ts`) removes `target/affected/nx-rust-context.json` before each collection and writes it only after a success (`REQ-BASELINE`). Reported from convesoft/mara on 2026-12-24 with 1.0.0-rc.5 and cargo-affected at c21ef98: after a commit that changes no Rust code, `collect --diff` runs only the six tests that never yield coverage. It exits with "refusing to overwrite stored coverage" and leaves the database as it was. The record is gone, so affected runs take the full suite and the next refresh collects everything.

cargo-affected gives every error of its own the exit status 1, and nextest's failing tests exit with 100. Its message is the only thing that names this refusal, so the plugin compares the database instead.

Out of scope: `collect --diff` succeeding when nothing new is stored, and merging the readable profiles of a test. Both belong to cargo-affected.

- [ ] Reproduce with the real cargo-affected
- [ ] The previous record returns after such an error, and the next affected run selects tests
- [ ] A failing test, a stopped collection, a changed database and a full collection still leave no record
- [ ] `REQ-BASELINE` and the CI page describe it
