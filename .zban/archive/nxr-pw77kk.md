---
title: Restore wasm libraries and detect shared build records
status: done
type: bug
priority: deferred
tags:
  - backlog
related:
  - nxr-z8cn3b
discovered_from: nxr-0ap8n4
created_at: 2026-11-16T20:48:18Z
closed_at: 2026-12-13T18:40:48Z
---

An ordinary `build` for `wasm32-unknown-unknown` emits `<name>.wasm` and `<name>.d` for a `cdylib`. Native library names miss both. The separate `wasm-build` target stages its own library since 4bf2195.

- [x] Build a wasm library through `targetTriple`, remove the artifact and verify a cache hit restores it. Check native builds still restore their own files.
- [x] Put a same-named binary from a second crate in the same artifact directory. Detect the shared unprefixed dependency record and avoid attributing it to the wrong crate.

See `REQ-CACHE-OUTPUTS`, `REQ-BUILD-INPUT-CHECK`.

## Summary of Changes

Ordinary build now declares the wasm cdylib file alongside the native variants. The graph and build input check use the same library record names. They track shared names separately for native and wasm builds. A binary and cdylib that share a wasm path leave both ordinary builds uncached. The isolated wasm-build compile still checks its own record. This implements REQ-CACHE-OUTPUTS, ADR-RESULTS-ONLY-CACHE and REQ-BUILD-INPUT-CHECK.

On Cargo 1.100.0 with a private RUSTUP_HOME, building a cdylib and then a second crate's same-named binary replaced both core_lib.wasm and core_lib.d. Before the fix a real Nx cache hit left core_lib.wasm missing and the input check selected both crates' cli.d. Adding the wasm output alone would let either build capture the other crate's file. Skipping cli.d for all targets would hide native input errors and reads in the isolated wasm-build stage.

With Nx 24.0.6 the regression tests deleted each library and record. A local cache hit restored core_lib.wasm and the native libcore_lib.so byte for byte without a Cargo build. Both deleted records stayed absent. An ordinary wasm build ignored the shared cli.d while the native build reported the binary's undeclared input. The mixed library retained its identifiable libcli.d.

Passed `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` separately for wasm-build-outputs.spec.ts, shared-executables.spec.ts, wasm-build.spec.ts, caching.spec.ts and kept-files.spec.ts. 113 tests passed. Six package tests skipped because wasm-bindgen 0.2.130 was unavailable. Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. PR CI covers the full unit and end-to-end suites.

Filed nxr-r4dc7m for the separate case of a wasm binary's own cache outputs.

After review, the cache guide now names the stored wasm library, explains why a binary and library sharing a wasm path disable both ordinary builds' caches even on native targets, and distinguishes the separate wasm-build stage. Formatting, Mara schema and project validation, and zban checks passed again.
