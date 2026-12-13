---
title: Check intersecting custom build globs beyond known Cargo artifacts
status: done
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-2m21ya
discovered_from: nxr-aa287j
created_at: 2026-12-13T17:34:30Z
closed_at: 2026-12-13T18:26:40Z
---

Two custom builds of one crate can declare overlapping outputs that name no final file in Cargo metadata. The collision check compares concrete paths, identical globs and globs under literal directories. A wildcard in a parent folder can hide an overlap from those checks.

- [x] Compare `rust/target/*/*.d` against `rust/target/debug` and `dist/*.d` against `dist/pa.*` with real Nx cache writes and restores. Check which shared files the two Cargo invocations can overwrite.
- [x] Where the overlap can restore the wrong files, refuse it before Cargo runs. Include disjoint profile and exclusion controls. Preserve the shared matcher for known files.

See `ADR-STAGED-BUILDS`, `REQ-CACHE-OUTPUTS` and `REQ-BATCHING`.

## Reproduction

In a scratch workspace with Nx 24.0.6 and Cargo 1.100.1, four cached targets ran `cargo build` with and without `--features extra`. Each pair used the two output declarations above. After deleting the shared file before each replay, both targets in each pair reported `[local cache]` and restored different contents.

- `rust/target/debug/pa.d` named `src/extra.rs` only for the feature build.
- The build script wrote `dist/pa.d` as `plain` or `extra`. Both versions were also restored when the first target excluded `dist/pa.*.d`. Cargo skips a fresh build script, so the second pair used a fresh Cargo target directory.

The real plugin fixture reproduced both overwrites in one Nx command per pair. On 27be8d9, Nx restored the first target and Cargo ran the second with `--all-features`. The dependency record gained `src/extra.rs`, and the custom file changed from `plain` to `extra`.

## Summary of Changes

The collision check now includes Cargo dependency records and combines the fixed parts of simple wildcard paths. The shared Nx matcher checks the candidates against both output lists, including exclusions. Checking only existing files misses cold builds. Checking only the shortest name misses longer names when a build excludes `pa.d`. A shared recursive glob now reports its literal folder. Updated ADR-STAGED-BUILDS. The tests cover REQ-CACHE-OUTPUTS, REQ-BATCHING and REQ-DIAGNOSTICS.

Both fixture cases now restore the original bytes and refuse the peer before Cargo runs. Disjoint profiles and excluded overlaps still pass. Under CI settings, serial `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` runs passed for stage.spec.ts (63), batch-builds.spec.ts (26) and kept-files.spec.ts (25).

Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

The executor cannot refuse a command where every build is a cache hit. Candidate paths do not prove all intersections of arbitrary glob expressions. Separate issue nxr-7nz991 tracks the linked-root exclusion and repository reentry cases from nxr-2m21ya.

Review found that the order of the two targets affected a mixed wildcard pair. With dist/a*/b/pa.d cached and dist/*/b/pa.? running, the fixture expected plain and received extra. Three stage cases also failed with a question mark, class or alternative against the literal file name. Preferring the literal segment now protects the file in both orders. The two new real Nx cases restored plain and refused the second build with zero Cargo build calls. Nx 24.0.6 expands dist/*.node to the x.node folder and dist/*/*.node to its inner.node file. Excluding dist/*.node/** removes that overlap.

The serial CI-environment runs passed 68 stage, 28 batch-builds and 25 kept-files tests, plus build, lint and formatting. Clarified ADR-STAGED-BUILDS and filed nxr-8ynj7n for confirmed overwrites involving recursive globs, repeated stars and alternatives.
