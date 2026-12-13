---
title: Restore wasm executables from ordinary binary builds
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-pw77kk
created_at: 2026-12-13T18:39:43Z
closed_at: 2026-12-13T19:11:39Z
---

Cargo 1.100.0 writes `<name>.wasm` for a binary built with `--target wasm32-unknown-unknown`. The plugin counts that binary as a possible writer when checking a cdylib for collisions. A binary's own ordinary build still declares only the native executable name. See REQ-CACHE-OUTPUTS.

- [x] Reproduce a missing wasm executable after deleting it and repeating a cached binary build with `targetTriple`.
- [x] Restore the executable without caching the dependency record. Keep native executable restores and collision checks working.

## Summary of Changes

Ordinary build now declares both the native executable and the exact binary name with .wasm appended. Cargo preserves hyphens in binary names. REQ-CACHE-OUTPUTS and ADR-RESULTS-ONLY-CACHE cover both files. The dependency record stays outside the cache and REQ-BUILD-INPUT-CHECK is unchanged.

On e909347 with Nx 24.0.6 and Cargo 1.100.0 in a private RUSTUP_HOME, cli:build --targetTriple=wasm32-unknown-unknown reported a local cache hit after deletion but reading my-cli.wasm failed with ENOENT. Changing the output flag alone then made the executor reject a native integration test over cli.wasm. It also made test batches keep wasm files they cannot replace. The guard and batch now exclude wasm files for host tests and benches. Both ordinary builds still run uncached on a binary and cdylib collision.

The fixture deleted each executable and my-cli.d and repeated the same build. A local hit restored my-cli.wasm and native my-cli byte for byte without running cargo build or restoring the record. The full command still ran Cargo metadata and lockfile maintenance. Repeating the copy directly with Nx DbCache and the graph's resolved outputs restored all 1,662,154 wasm bytes and 4,585,088 native bytes with zero Cargo calls. Neither cache entry contained a .d file.

Passed `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` separately for wasm-build-outputs.spec.ts, caching.spec.ts, shared-executables.spec.ts, kept-files.spec.ts and test-after-build.spec.ts. All 120 tests passed. An isolated copy with #126 at d339460 also passed all 28 shared-executables cases, including aliases and wrappers.

Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. PR CI covers the full unit and end-to-end suites because of the local memory limit.
