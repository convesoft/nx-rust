---
title: Check Linux nextest linking for napi crates
status: done
type: task
priority: deferred
tags:
  - spike
  - backlog
created_at: 2026-11-12T18:20:01Z
closed_at: 2026-12-13T17:02:45Z
---

The Linux Cargo tests at c48a27ef used the `napi-addons` fixture with napi 3.16.2 and napi-sys 3.4.1. Both the workspace and addon-a passed with default `dyn-symbols`. The macOS comparison belongs to nxr-wfzc23.

- [x] Run nextest against the same napi fixture on Linux. Record versions, features and any difference from `cargo test`.
- [x] If linking needs a flag, decide whether the plugin should supply it. Record the result here and revise the risk as needed.

See `RISK-NAPI-TOOLING`, `ADR-CI-LINUX-ONLY`.

## Linux results

Neither runner needed a linker flag or a feature override. Keep the plugin's default flags. RISK-NAPI-TOOLING still applies when napi-rs changes how it resolves Node symbols.

On x86_64-unknown-linux-gnu, I used Cargo and rustc 1.100.0 and cargo-nextest 0.9.152. The nextest archive matched the SHA-256 in `.github/actions/unit-tests/action.yml`. I copied `nx-rust/test/fixtures/napi-addons` at 6792f38a, unchanged since c48a27ef. In the copy's `rust/crates/addon-a/src/lib.rs`, I added one test that calls the `#[napi]` function directly in Rust.

```rust
#[test]
fn calls_sum_a() {
    assert_eq!(sum_a(2, 3), 7);
}
```

I ran each command in the copy's `rust` directory, one at a time with a fresh `CARGO_TARGET_DIR`. The lockfile stayed unchanged.

| Command | Unit test binaries | Result |
| --- | ---: | --- |
| `cargo test --workspace` | 6 | 1 passed |
| `cargo nextest run --workspace` | 6 | 1 passed |
| `cargo test -p addon-a` | 1 | 1 passed |
| `cargo nextest run -p addon-a` | 1 | 1 passed |

Only `cargo test --workspace` also checked doctests. It found none in `consumer`, `core_napi` or `shared`. All six workspace test binaries had matching SHA-256 hashes across runners. The `addon-a` test binary had the same hash in all four runs. `readelf -d` showed no dependency on libnode. `nm -D -u` showed `dlsym` and no unresolved `napi_*` or `node_*` symbols.

For both selections, `cargo tree -e features -i napi-sys` showed that `napi` 3.16.2 enables `napi4` and `dyn-symbols` by default. It disables the defaults of `napi-sys` 3.4.1 and forwards those features explicitly. Both crates resolved `napi1` through `napi4` and `dyn-symbols`. The fixture used `libloading` 0.9.1 for symbol lookup, `napi-derive` 3.7.1 and `napi-build` 2.6.0.

## Summary of Changes

Recorded the Linux comparison above. `cargo test` and `cargo nextest run` both passed with `--workspace` and `-p addon-a`. No plugin or Mara change was needed. The test covers Rust linking and a direct Rust call. It does not load an addon in Node. The macOS run remains in nxr-wfzc23 under ADR-CI-LINUX-ONLY.

`pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. CI on the pull request covers the full unit and end-to-end suites.
