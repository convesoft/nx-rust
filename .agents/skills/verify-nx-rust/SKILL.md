---
name: verify-nx-rust
description: Drive the built nx-rust plugin through the real Nx CLI and Cargo. Use after changing project discovery, cached artifacts, task batching or Rust test execution, or to reproduce a reported regression with terminal evidence.
---

# Verify nx-rust

## Launch

Start at the repository root with the locked dependencies installed (`pnpm install --frozen-lockfile` on a fresh checkout). Use Node 26 as in CI, pnpm from the root package manifest, Cargo and rustc 1.91 or later, and a working host linker. On Linux the terminal harness uses util-linux `script`, `findmnt` and coreutils `timeout`. The macOS path uses the system `script` and `stat`.

```sh
pnpm nx build nx-rust --skip-nx-cache
.agents/skills/verify-nx-rust/verify.cjs doctor
.agents/skills/verify-nx-rust/verify.cjs graph
```

Wait for `PASS graph`. Five projects and the expected dependency edges must come back through the built plugin. The CLI exits after each command. For a full pass, use `all` in place of `graph`.

Each drive creates a private directory with `mktemp -d "$TMPDIR/agent.XXXXXXXX"`. For an unset, unwritable or memory-backed parent the helper falls back to disk-backed `$HOME/.tmp` with mode 0700. Every feature gets a fresh copy of the four-crate `subfolder-workspace` fixture, its own Nx cache and Cargo target directory, and a tiny executable that prints `api::describe()`. The fixture links the local Nx installation and built package. Each Nx command gets a separate pseudo-terminal. The daemon, cloud cache, Cargo network access and rustup auto-install are off. Drives can share an unchanged build. Do not rebuild it while a drive runs.

## Doctor

```sh
.agents/skills/verify-nx-rust/verify.cjs doctor
```

Run this read-only check first if anything looks wrong. Check the printed checkout, revision, build time, pinned Nx version and Rust versions. It rejects missing prerequisites and plugin inputs newer than the compiled entry. Timestamps cannot prove which edits were compiled. Rebuild after switching revisions or editing the plugin. A successful doctor still needs a CLI run to prove discovery.

## Drive

Read the [feature index](features/README.md) and run the matching command from **Helpers**. Use `all` for changes that span features. The helper loads the repository's fixture and Cargo logger, then runs the user's Nx commands. It never sets a cache result or injects a project graph. Exercise every entry listed in the matching recipe, including failures and repeats. Report a missing precondition and the failed step instead of dropping a check.

## Evidence

Copy the absolute path printed after `Evidence`. Check the files there even on failure.

- `report.json` records the build, tools, completed features, verdict and any error. Require exit 0 and `PASS` for the requested scope.
- `steps.jsonl` records each feature, Nx arguments, combined terminal output, expected and actual exit status, Cargo calls, file edits and binary observations. Cite both the action and what changed. Replayed output can contain compiler lines. Check the Cargo log and the resulting files before claiming a rebuild or cache hit.
- `graph.json` is the exported Nx graph for the graph drive. Inspect `graph.nodes` and `graph.dependencies`.

Keep the evidence private until reviewed for machine paths. The fixture has no publishing step or registry install. These checks cover one local build, fixture and host. Package installation, the daemon, optional tools and alternate toolchains have separate [automated checks](../../../nx-rust/docs/verification.mara.md). Keep those checks when assessing test overlap.

## Cleanup

On success or failure the helper removes its own `work/` subtree, including the fixture, Cargo wrapper, cache and binaries. Confirm that `work/` is absent and the proof files still exist. After an interruption, stop only a process started by this run, by PID, then remove only `work/` under the exact printed directory. Preserve the evidence directory. Never reset a shared Nx daemon or clean the user's Cargo workspace.

## Helpers

Run the executable directly from the repository root. Where `berth` is installed, prefix the build and drives with `berth` to queue heavy work.

```sh
.agents/skills/verify-nx-rust/verify.cjs all
.agents/skills/verify-nx-rust/verify.cjs graph
.agents/skills/verify-nx-rust/verify.cjs cache
.agents/skills/verify-nx-rust/verify.cjs batch
.agents/skills/verify-nx-rust/verify.cjs test
```
