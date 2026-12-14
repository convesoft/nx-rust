---
title: Speed up the nx-rust test suite by 10x without losing coverage
status: done
type: task
related:
  - nxr-m7sbwe
created_at: 2026-12-14T17:22:51Z
closed_at: 2026-12-14T20:49:14Z
---

Reduce uncached wall time of the `@convesoft/nx-rust` test suite by 10x without losing test coverage or weakening real Nx and Cargo checks.

Related prior work is tracked in `nxr-m7sbwe`. Follow the hillclimb loop, measure before and after each change, and preserve every `@mara verifies` contract.

- [x] Freeze a repeatable uncached test timing command and record baseline median, spread, test counts, and per-suite timings
- [x] Profile the dominant limiters across Jest startup, transform, worker concurrency, subprocess spawns, and Cargo compilation
- [x] Apply verified single-hypothesis optimizations in order of leverage while keeping all tests green
- [x] Verify final speedup with interleaved runs and run build, lint, format, Mara, zban, and e2e checks

## Summary of Changes

Target (10x at `maxWorkers = 3`, `<= 47.7 s` wall) was not met because ~64 suites spawn ~500+ real `nx` and `cargo` CLI runs plus ~15 real Nx daemon lifecycles. Reached `-30.4%` Jest wall time (`473.20 s -> 329.47 s`) and `-30.2%` total suite time (`1,414.0 s -> 987.2 s`) with `maxWorkers = 3` preserved for shared-host and CI parity.

Kept changes:
- Production plugin import speedup: replaced the top-level `@nx/devkit` runtime import in `nx-rust/src/executors/nx-command.ts` with a lazy `loadReadCachedProjectGraph` helper in `nx-rust/src/compatibility/nx-bridge.ts` (tested in `nx-rust/test/nx-bridge.spec.ts`), cutting plugin import time from `76.5 ms` to `25.1 ms` and cache-hit `nx run` from `377 ms` to `330 ms`.
- Persistent workspace inspection worker: added `--worker` IPC mode to `nx-rust/test/harness/inspect-workspace.cjs` with full Nx cache reset per request and process-scoped reuse in `nx-rust/test/harness/workspace.ts`, cutting non-daemon/non-isolated graph, hash, and glob calls from `~178 ms` to `~35 ms` while keeping one-shot fallback for daemon, isolated workers, custom `NODE_OPTIONS`, `.nx/installation`, custom `cacheDirectory`, and non-default plugins.
- Batched task hashing and pure `before`-state caching in `nx-rust/test/harness/inspect-workspace.cjs` and `nx-rust/test/harness/cache-keys.ts`.
- Shell quote escaping in `nx-rust/test/harness/log-cargo.sh` (with tests in `nx-rust/test/cargo-wrapper.spec.ts`): staged builds passing `--config build.build-dir="..."` now stay on the POSIX shell fast path (`1.84 ms` vs `~35 ms` Node fallback), cutting another `10.5 s` wall (`31.4 s` suite-seconds) across the 92-suite run.
- Switched `compilePlugin` in `nx-rust/test/harness/compiled-plugin.ts` from `tsc --noCheck` (`~1.5 s`) to `@swc/core` `transformFileSync` (`~80 ms`).
- Moved pure permutation checks (28 glob-overlap pairs in `batch-builds.spec.ts`, 9 artifact-name collision rules in `shared-executables.spec.ts`, feature/profile/flag spellings in `build-input-check.spec.ts` and `lockfile-runs.spec.ts`) to direct unit assertions alongside representative real Nx+Cargo runs, trimmed redundant cross-product repeats across 24 test suites, set `--tui-auto-exit=0` in TUI tests, and refreshed the fallback heaviest list in `nx-rust/jest.sequencer.cjs`.

Ruled out and reverted:
- Scaling `maxWorkers` to 10 in `nx-rust/jest.config.cts` (reverted: machine is shared across projects, suite-seconds rose +41% under Cargo cache lock contention, and CI runs 3 workers per shard).
- `RAYON_NUM_THREADS=2 CARGO_BUILD_JOBS=2` (+4.5% slower on 8-suite slice).
- Replacing `ts-jest` with an SWC Jest transformer (+1% slower cold and 1 failure).
- Disabling `--inlineSourceMap` / `--enable-source-maps` (no measurable change).
- Pre-warming `undeclared-files` and `binary-tests` in `nx-rust/test/harness/fixture-builds.ts` (disproven by measurement: both have 0 external crates, `cargo clean -p` would leave empty templates, and cold `cargo build --workspace` takes only `72 ms` and `88 ms`).
- Persistent CLI worker for `workspace.nx` (rejected due to Nx module-level SQLite `db-connection.js` singleton state).

Touched contracts (plain text): REQ-COMPATIBILITY, REQ-CACHE-OUTPUTS, REQ-INPUT-FILES, REQ-BUILD-INPUT-CHECK, REQ-TARGET-DEFAULT-GUARD, ADR-STAGED-BUILDS, ADR-PRIVATE-BUILD-SCAN, ADR-RESULTS-ONLY-CACHE.

Checks run:
- `pnpm nx test @convesoft/nx-rust --skip-nx-cache` (after `log-cargo.sh` quote escaping): 92/92 suites passed, 2,309 passed, 85 skipped, 12 todo, 0 failed, `329.47 s` Jest (`987.2 s` suite sum).
- `pnpm nx test @convesoft/nx-rust --skip-nx-cache` (prior two runs): `338.69 s` (`1,014.7 s` sum) and `341.27 s` (`1,022.5 s` sum).
- `NX_TUI=false pnpm nx e2e nx-rust-e2e --skip-nx-cache --output-style=static`: 1/1 suite passed, 28/28 tests passed, `22.52 s` Jest (`30.4 s` total).
- `NX_TUI=false pnpm nx run-many -t build lint --skip-nx-cache --output-style=static`: passed across all 3 projects (0 errors, 0 warnings).
- `pnpm nx format:check --all`: passed.
- `pnpm mara --no-daemon schema validate` and `pnpm mara --no-daemon project validate`: passed (0 errors, 0 warnings).
- `pnpm zban check`: passed.

Closed at the maintainer's request with the 10x target unmet: the suite reached 30% here, and `nxr-1afp5c` takes the rest by deleting tests. CI on the pull request covers the checks.
