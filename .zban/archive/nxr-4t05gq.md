---
title: Measure how baseline age affects test selection
status: done
type: task
priority: deferred
tags:
  - spike
  - backlog
created_at: 2026-11-12T18:20:01Z
closed_at: 2026-12-13T18:01:40Z
---

The default threshold for full collection is 100 commits. Measure it on a repository with enough history.

- [x] For one change compare selected tests against baselines 1, 10, 50 and 200 commits behind. Record the extra work and any missed tests.
- [x] Recommend keeping or changing the threshold. Record the measurements here and revise the risk or requirement if warranted.

See `RISK-BASELINE-DRIFT`, `REQ-BASELINE`.

## Measurement

Keep `fullCollectThreshold = 100` for now. At 100 and 101 commits the same 16 tests ran for the edit, but the default refresh jumped from 13 tests to 35. Each refresh started from a full collection with no intervening updates. After a gap of 200 commits, raising the threshold to 200 saved 10 test executions on that single refresh. Repeated incremental updates can leave unchanged tests tied to older commits. The cost of that pipeline remains open in nxr-66mdej. The wall times overlapped. This controlled history gives no evidence that a different default would save time on users' repositories.

| Commits behind HEAD | Selected | Extra | Missed | Refresh | Test seconds | Refresh seconds |
| ---: | ---: | ---: | ---: | --- | --- | --- |
| 0 | 3 | 0 | 0 | diff 0 | 1.37 (1.25 to 1.78) | 0.76 (0.71 to 0.88) |
| 1 | 4 | 1 | 0 | diff 1 | 1.55 (1.33 to 2.98) | 0.81 (0.79 to 0.90) |
| 10 | 5 | 2 | 0 | diff 2 | 1.48 (1.39 to 2.07) | 0.81 (0.78 to 0.91) |
| 50 | 10 | 7 | 0 | diff 7 | 1.37 (1.32 to 1.55) | 0.80 (0.73 to 0.91) |
| 100 | 16 | 13 | 0 | diff 13 | 1.39 (1.31 to 1.68) | 0.85 (0.75 to 0.86) |
| 101 | 16 | 13 | 0 | full 35 | 1.42 (1.39 to 1.73) | 0.84 (0.78 to 0.97) |
| 200 | 28 | 25 | 0 | full 35 | 1.39 (1.33 to 1.49) | 0.86 (0.78 to 0.87) |

The extra and missed columns compare nextest binary and test names against the fresh run. The intervening commits kept test names, manifests, the lockfile and coverage of `math.rs` stable. Zero misses here checks that the original tests stayed selected under those conditions. The fresh set was `basics tests::triple_works`, `runner::cli prints_four` and `consumer tests::ready_works`. The plugin includes the latter two because they can start the runner binary. Every extra test was `basics zone_N::heaviest_parcel` for a zone changed since collection. Seven unrelated tests stayed out even at 200 commits.

Five serial passes per command alternated ascending and descending ages. All 35 selection runs and 40 refreshes succeeded with the same test sets for each case. Times are median and range for the whole pnpm command on a shared Linux host with warm Cargo builds and the Nx cache disabled. Nextest reported at most 17 ms for the selected tests and 43 ms for the refresh tests. Most time was outside test execution. At 200 commits, `--fullCollectThreshold=200` refreshed 25 tests with `--diff` in 0.82 s (0.75 to 0.85). These small tests cannot predict a production speedup.

### Reproduce the comparison

Use the built plugin at `b9ff8dd`, Nx 24.0.6, Rust 1.100.1 with llvm-tools, cargo-affected 0.4.1 and nextest 0.9.152. Set `CARGO_BUILD_JOBS=4`, `NEXTEST_TEST_THREADS=4` and `NX_DAEMON=false`. Copy `nx-rust/test/fixtures/affected-tests` to a private Git repository and register `@convesoft/nx-rust` in `nx.json`. At `b9ff8dd` the fixture had only one source revision.

1. In `rust/crates/basics/src/lib.rs`, add `pub mod zone_N;` for N = 1 through 25. For the initial commit, give each `zone_N.rs` the following source with N replaced by its number.

   ```rust
   pub fn fee(kg: usize) -> Option<u32> {
       [N].get(kg).copied()
   }

   #[test]
   fn heaviest_parcel() {
       assert_eq!(fee(0), Some(N));
   }
   ```

2. For each zone in ascending order, add weights K = 1 through 8 in order. Append the numeric fee N + 2K to the array on the same line and update the assertion to check that weight and fee. Commit each weight separately. These 200 commits extend the supported parcel weights and keep all 35 test names stable.
3. At each listed revision run `pnpm nx run rust:coverage-baseline --fullCollect --skip-nx-cache`. Save `rust/target/affected/{coverage.db,nx-rust-context.json}` together. Each database held all 35 names at the expected `HEAD~age` SHA and all context records matched.
4. At the final tip replace `x * 3` with `x + x + x` in `rust/crates/basics/src/math.rs`. Leave the edit uncommitted to keep the distances exact. Restore each pair before running `NX_RUST_TEST_MODE=affected pnpm nx run-many -t test -p basics,macros,app,runner,consumer --skip-nx-cache --output-style=static`. Compare nextest `PASS` names. Full mode passed all 35. The clean tip with fresh coverage selected none.
5. For refreshes, remove the edit, restore each original pair and run `pnpm nx run rust:coverage-baseline --skip-nx-cache --output-style=static`. Count nextest executions and check the reported reason. Repeat at 200 with the threshold override.
6. As a fault control, use `x * 4` in place of `x * 3`. Full mode, fresh coverage and all four requested ages failed only `triple_works` with 8 instead of 6. This checks one fault. Zero misses relative to fresh coverage cannot rule out faults that both selections miss.

## Summary of Changes

Measured the same edit with seven real coverage databases. Clarified RISK-BASELINE-DRIFT and kept REQ-BASELINE and the default threshold unchanged. The controlled history isolates the effect of changes to covered Rust code. It does not replace validation on a production repository.

The comparison and fault control above passed. Local checks passed with `berth pnpm nx run-many -t build lint`, `berth pnpm nx test nx-rust --testPathPatterns=affected-coverage.spec.ts --skip-nx-cache --runInBand`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. PR CI covers the full unit and end-to-end suites.
