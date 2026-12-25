---
title: Edits behind a symlinked .cargo/config.toml keep the cache key and restore a stale build
status: done
type: bug
priority: high
discovered_from: nxr-537pvn
created_at: 2026-12-25T16:59:43Z
closed_at: 2026-12-25T19:34:45Z
---

A workspace whose `.cargo/config.toml` is a symbolic link to another visible file in the repository gets a wrong cache hit after an edit to that file. This contradicts `GOAL-TRUSTED-CACHE` and `REQ-INPUT-FILES`, which count the applicable Cargo configuration as an input. No warning appears in the contracts for this case: `RISK-HOST-ENVIRONMENT` covers configuration that is ignored or outside the repository.

Minimal case, with the built-in cache of Nx 24.0.6, fixture `subfolder-workspace`:

1. Give `model` a `src/main.rs` that prints `env!("FLAVOUR")`. Write `[env]\nFLAVOUR = "a"` to `tools/cargo.toml` and link `.cargo/config.toml` to `../tools/cargo.toml`.
2. `nx run model:build`. The binary prints `a`.
3. Write `FLAVOUR = "b"` to `tools/cargo.toml` and run `nx run model:build` again. Nx restores from the cache and the binary still prints `a`. Plain `cargo build` from an empty target folder gives `b`.

Observed on 99f45b8 for a link at the repository root with `NX_DAEMON=false` and `true`, and for `rust/.cargo/config.toml` with `NX_DAEMON=false`. A regular file at the same path runs the task again. nxr-wdj7bz found that Nx reuses the hash of a link after its target changes, and fixed it for Clippy and rustfmt configuration only. Links at `rust-toolchain.toml`, the root `Cargo.toml` and files named by `include` were not checked and probably need the same look.

Found by `nx-rust/test/wrong-cache-hits.spec.ts` (nxr-537pvn) while it was being written: seed 20261233, edit 34, `linkedConfig -> a`. That setting is left out of the committed table, so the seed no longer replays this case. To check a fix, add the setting back as the comment in the spec describes.

- [x] Hash the content behind a linked Cargo configuration file on each cache lookup, and check the other linked configuration files
- [x] Add a regression test that runs the case above
- [x] Add `linkedConfig` back to the table in `wrong-cache-hits.spec.ts`

Done when: the minimal case reruns the build with and without the daemon, and the generated test passes with the setting included.

## Summary of Changes

Graph discovery now finds the links among the files that a workspace names one by one: its Cargo configuration files, the files that they include, the toolchain files, the root manifest and the member manifests. The cached targets of the workspace, `lockfile` and `hakari-check` read through each link on every cache lookup, the way `lint` and `fmt-check` already did for their own configuration, and declare the file behind it for `nx affected` where Nx sees it. Every one of these links had the defect. An ignored link keeps its warning.

Not covered: links that only the crate folder's wildcard matches, such as a linked source file, and linked manifests of path dependencies outside the workspace.

The review found two gaps. The links in the middle of a chain are now declared for `nx affected` too. With the daemon, an edit to an ignored file behind a link left the graph without what the new content names, such as a newly included file, and a later edit to that file restored a stale build. The runtime input now carries the digest that the file had at graph creation. While the content differs, the tasks restore nothing and warn to run `nx reset`.

The second review found that equal checkouts could get different keys. Nx combines runtime inputs in the order of their commands, which began with a hash over the command, and so over the folders of Node, the plugin and the checkout that it names. Targets with more than one such input, such as `build`, had this before the change. The hash now takes a name for each probe instead of its command, so the keys of these targets can change once.

`linked-files.spec.ts` also compares the keys of five checkouts, each with its own copy of the plugin. It checks seven kinds of link and runs the case above with real Nx, with and without the daemon and with an ignored file behind the link. Twelve of its fifteen tests fail without the fix. Two more cover linked `clippy.toml` and `rustfmt.toml` files with links that are a minute old, and fail when the reading that nxr-wdj7bz added is taken out. #143 had removed the rustfmt case.

`linkedConfig` is back in the table of `wrong-cache-hits.spec.ts`. That changes what each seed does, so the default seeds are now 20270237 and 20270310, in which cargo gave another result after an edit of every setting. Without the fix the default run reports three wrong hits.

Checks: both specs, `check`, `check:assumptions` and the four `verify:nx-rust` drives pass. CI on the pull request covers the full suites.
