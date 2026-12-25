---
title: Edits behind a symlinked .cargo/config.toml keep the cache key and restore a stale build
status: todo
type: bug
priority: high
discovered_from: nxr-537pvn
created_at: 2026-12-25T16:59:43Z
---

A workspace whose `.cargo/config.toml` is a symbolic link to another visible file in the repository gets a wrong cache hit after an edit to that file. This contradicts `GOAL-TRUSTED-CACHE` and `REQ-INPUT-FILES`, which count the applicable Cargo configuration as an input. No warning appears in the contracts for this case: `RISK-HOST-ENVIRONMENT` covers configuration that is ignored or outside the repository.

Minimal case, with the built-in cache of Nx 24.0.6, fixture `subfolder-workspace`:

1. Give `model` a `src/main.rs` that prints `env!("FLAVOUR")`. Write `[env]\nFLAVOUR = "a"` to `tools/cargo.toml` and link `.cargo/config.toml` to `../tools/cargo.toml`.
2. `nx run model:build`. The binary prints `a`.
3. Write `FLAVOUR = "b"` to `tools/cargo.toml` and run `nx run model:build` again. Nx restores from the cache and the binary still prints `a`. Plain `cargo build` from an empty target folder gives `b`.

Observed on 99f45b8 for a link at the repository root with `NX_DAEMON=false` and `true`, and for `rust/.cargo/config.toml` with `NX_DAEMON=false`. A regular file at the same path runs the task again. nxr-wdj7bz found that Nx reuses the hash of a link after its target changes, and fixed it for Clippy and rustfmt configuration only. Links at `rust-toolchain.toml`, the root `Cargo.toml` and files named by `include` were not checked and probably need the same look.

Found by `nx-rust/test/wrong-cache-hits.spec.ts` (nxr-537pvn) while it was being written: seed 20261233, edit 34, `linkedConfig -> a`. That setting is left out of the committed table, so the seed no longer replays this case. To check a fix, add the setting back as the comment in the spec describes.

- [ ] Hash the content behind a linked Cargo configuration file on each cache lookup, and check the other linked configuration files
- [ ] Add a regression test that runs the case above
- [ ] Add `linkedConfig` back to the table in `wrong-cache-hits.spec.ts`

Done when: the minimal case reruns the build with and without the daemon, and the generated test passes with the setting included.
