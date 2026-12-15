---
title: Simplify and trim nx-rust production code and test harness without breaking behavior
status: done
type: task
created_at: 2026-12-15T06:43:53Z
closed_at: 2026-12-15T07:59:05Z
---

## Goal

Reduce line count and reader load across `nx-rust/src/` (40,399 lines across 134 `.ts` files) and `nx-rust/test/harness/` (6,432 lines) by deleting dead code, deduplicating shared logic, consolidating over-split internal modules, and trimming essay-style JSDoc that restates code or `nx-rust/docs/*.mara.md`, while preserving every Mara contract, `@mara` marker, invariant comment, public API, and passing test.

## Baseline (measured at `23fbe64`)

- `nx-rust/src/`: 40,399 lines (28,337 code, 10,199 comments including 258 `@mara` markers, 1,863 blank)
- `nx-rust/test/harness/`: 6,432 lines (4,398 code, 1,629 comments, 383 blank)

## Done when

- [x] Dead code and redundant internal wrappers removed across `nx-rust/src/{cargo,compatibility,generators,tools}/`
- [x] `nx-rust/src/release/` consolidated and deduplicated without changing release or publish behavior
- [x] `nx-rust/src/graph/` consolidated and deduplicated without changing graph, input, or target-default behavior
- [x] `nx-rust/src/executors/` consolidated and deduplicated without changing execution, batching, staging, or affected-test behavior
- [x] Dead post-#143 test harness code and redundant helpers trimmed in `nx-rust/test/harness/`
- [x] All `@mara` markers preserved and `pnpm mara --no-daemon schema validate && pnpm mara --no-daemon project validate` pass with zero errors
- [x] `pnpm nx format:check --all` passes
- [x] `pnpm nx run-many -t build lint test` passes
- [x] `pnpm nx e2e nx-rust-e2e` passes
- [x] `zban check` passes

## Summary of Changes

Cut 14,037 lines (-30.0%) across `nx-rust/src/` and `nx-rust/test/harness/` after `oxfmt` normalization without changing any Mara contract, public API, diagnostic string, or passing check.

### Line counts (baseline `23fbe64` to current, post-`oxfmt`)

- `nx-rust/src/`: 40,399 to 28,303 (-12,096 lines, -29.9%; -2,721 code, -9,198 comments; 134 to 126 `.ts` files)
  - `src/cargo/`: 1,962 to 1,382 (-580, -29.6%)
  - `src/compatibility/`: 1,170 to 903 (-267, -22.8%)
  - `src/executors/`: 16,048 to 11,401 (-4,647, -29.0%)
  - `src/generators/`: 895 to 695 (-200, -22.3%)
  - `src/graph/`: 14,403 to 9,521 (-4,882, -33.9%)
  - `src/release/`: 5,188 to 3,834 (-1,354, -26.1%)
  - `src/tools/`: 591 to 450 (-141, -23.9%)
- `nx-rust/test/harness/`: 6,440 to 4,499 (-1,941 lines, -30.1%; -467 code, -1,439 comments)
- `@mara` markers in `nx-rust/src/`: 258 of 258 preserved.

### Key structural changes

- Added `nx-rust/src/common.ts` (`isRecord`, `compareText`, `formatList`, `errorCode`, `messageOf`, `pushMap`), `nx-rust/src/graph/workspace-index.ts` (shared Cargo package indexing and path-dependency traversal), and `forwardSignals` in `nx-rust/src/cargo/run-cargo.ts`.
- Deleted dead code (`sameRegistry`, `memberSpecs`, `ReleaseRepository.manifests`, and dead post-#143 `sparse-registry`/`registry-server`/`publish-runs`/`affected` harness options and hooks).
- Consolidated 10 over-split internal files (`publish-crates.ts`, `publish-environments.ts`, `publish-messages.ts`, `publish-registry.ts`, `version-checks.ts`, `target-defaults-causes.ts`, `target-defaults-meaning.ts`, `target-defaults-report.ts`, `target-fields.ts`, `names.ts`).
- Collapsed 9 repeated Nx private-module loaders in `compatibility/nx-bridge.ts`, unified `affected`/`baseline` status and schema-1 report validation, shared `physicalDirectories` and cdylib group scaffolding in `executors/`, and simplified the `fixture-builds.ts` lock while keeping all test-speed optimizations.
- Trimmed multi-paragraph essay JSDoc while keeping all `@mara` markers and invariant comments.

### Checks run

- `pnpm nx format:check --all`: passed
- `pnpm nx run-many -t build lint test`: passed (83 of 86 suites, 1,118 passed, 43 skipped for missing optional tools)
- `pnpm nx e2e nx-rust-e2e`: passed (23 of 23 tests)
- `pnpm mara --no-daemon schema validate && pnpm mara --no-daemon project validate`: passed (0 errors, 0 warnings)
- `zban check`: passed
