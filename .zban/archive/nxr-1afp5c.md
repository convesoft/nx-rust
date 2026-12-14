---
title: Purge unit tests that give no clear signal
status: done
type: task
related:
  - nxr-7z1c0y
  - nxr-m7sbwe
created_at: 2026-12-14T19:58:08Z
closed_at: 2026-12-14T20:33:00Z
---

The unit suite of `@convesoft/nx-rust` has about 2,300 tests in 92 spec files and takes about 975 suite-seconds (5m25s wall at three workers) after `nxr-7z1c0y`. The maintainer asked for a purge: delete every test that gives no useful, clear signal, aiming to remove at least half, so that the suite runs much faster and fails less often for reasons that say nothing about the plugin. This deliberately trades exhaustive corner-case coverage for speed and signal, unlike `nxr-7z1c0y` and `nxr-m7sbwe`, which kept coverage.

Categories to delete: tests of the test harness itself, permutation tables through one code path, duplicates across layers, exotic corner cases, wording-only assertions, tests of Nx or Cargo behaviour, mode-matrix repeats, "nothing happens" variations, implementation-detail assertions, timing-prone tests, dead tests, and slow tests with little marginal value.

Keep: one clear test per user-visible behaviour and realistic failure, the cache-key matrix rows per kind of input, the end-to-end suite, and at least one `@mara verifies` check for every accepted requirement and behavioural decision.

- [x] Record a baseline of per-test timings and of the plugin code the suite executes
- [x] Classify every test with a swarm of Haiku subagents against the categories, and review the nominations
- [x] Delete the nominated tests, the helpers, harness code and fixtures that only they used, and update the test documentation
- [x] Compare executed plugin code before and after, and restore a test where a behaviour that matters lost every check
- [x] `pnpm nx run-many -t build lint test`, `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e`, Mara validation and `pnpm zban check` pass
- [x] CI passes on the pull request

## Summary of Changes

The work sits on top of the unmerged `nxr-7z1c0y` commit (9b59727), which is the baseline for every number here. All measurements are local, uncached, at three workers, without cargo-nextest, cargo-hakari, cargo-affected and the wasm tools, which CI installs.

| | Before | After |
| --- | --- | --- |
| Spec files | 92 | 86 |
| Tests | 2,406 (2,309 passed, 85 skipped, 12 todo) | 1,161 (1,118 passed, 43 skipped) |
| Lines in `nx-rust/test/*.spec.ts` | 58,928 | 33,987 |
| Sum of suite times | 974 s | 369 s |
| Wall time of `nx test` | 5m25s | 2m03s |
| Plugin source lines the suite executes | 24,991 of 27,642 (90.4%) | 23,593 (85.4%) |
| `@mara verifies` markers | 255 | 187 |

How it was done:

- A TypeScript-AST inventory gave every test declaration a stable id with its measured time. 125 Haiku subagents classified all 1,515 declarations against twelve categories, and a second swarm of 38 went over the 180 tests that still took a second or more. I reviewed the nominations, and an AST tool applied them: it removed the tests, trimmed `it.each` tables and pruned the helpers, imports and harness exports that nothing used any more.
- Deleted or trimmed declarations by category: exotic corner cases 293, permutation tables 137, duplicates 114, implementation details 70, "nothing happens" variations 62, harness and fixture tests 58, mode-matrix repeats 41, timing-prone tests 41, slow tests with little marginal value 41, wording-only 30, tests of Nx, Cargo or Git 19, `it.todo` 12.
- Deleted whole files: `cargo-wrapper.spec.ts`, `dotenv-runs.spec.ts`, `fixture-builds.spec.ts`, `fixture-workspace.spec.ts`, `fixtures.spec.ts` and `sparse-registry.spec.ts`. Five end-to-end tests went as well (28 to 23).
- Kept against the nominations: 28 cheap cache-key matrix rows, the sequencer's sharding guard, the missing `napi_build::setup()` failure, the no-false-failure check for files generated in `OUT_DIR`, the `--exclude-task-dependencies` digest guard and the wasm-build target inference test.
- By hand: the batch environment test, a known CI flake, went from 14 nx commands to 4 (no daemon leg, no terminal UI); the release lockfile failure test lost the leg that waited about 10 s for cargo's network retries; `jest.sequencer.cjs` has a new fallback `heaviest` list; `nx-rust/test/README.md` no longer describes the deleted specs.

What was lost, knowingly: the 1,398 plugin source lines that no unit test executes any more are almost all error paths for states that are hard to reach, such as malformed cargo JSON or JUnit output, killed processes, two plugin copies or entries disagreeing, registry settings chosen through dotenv files in `nx release publish`, nested or outside-repository artifact directories, and `dep-info-basedir`. `graph/inputs.ts` lost nothing and `graph/caching.ts` lost 10 lines. No fixture became unused. Nothing checks the fixtures themselves any more: after changing one, run `cargo test --locked` and `cargo fmt --check` in its workspaces. The tests that need the tools CI installs were trimmed without a local run, so CI on the pull request is their first run.

Checks run on the final tree: `pnpm nx run-many -t build lint test` (83 suites and 1,118 tests passed, three times in a row), `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e` (23 passed), `pnpm mara --no-daemon schema validate` and `project validate` (0 errors: every accepted requirement and behavioural decision keeps a check), `pnpm zban check`. CI on the pull request covers the last item.
