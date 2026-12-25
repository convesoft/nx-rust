---
title: Find wrong cache hits with generated edits, Nx's hasher and real Cargo
status: done
type: task
created_at: 2026-12-25T16:17:29Z
closed_at: 2026-12-25T18:11:05Z
---

Goal: find wrong cache hits automatically (`GOAL-TRUSTED-CACHE`). `nx-rust/test/cache-keys.spec.ts` consists mostly of handwritten rows, while many closed bugs concern an input that no row had (`nxr-p5ybc0`, `nxr-rpcfg4`, `nxr-wdj7bz`, `nxr-08gwaj`, `nxr-vaywmh`, `nxr-1by7h4`).

Add one seeded, generated differential test in a new spec file. After random edits to a fixture workspace, a target whose Nx hash is unchanged must give the same result when real Cargo runs it from a clean build directory. The oracle must not read the plugin's own list of inputs. A changed hash with an unchanged result is allowed. Documented limitations such as undeclared build-script inputs (`REQ-BUILD-SCRIPT-INPUTS`, `ADR-DECLARED-INPUTS`) are left out by contract ID.

- [x] Add the test with a table of edits, combinations and sequences, a fixed default seed and a bounded case count (about 60 s in CI)
- [x] A failure prints the seed and the edit sequence, and the seed replays it; document the seed variable
- [x] Prove that it can fail: remove one real input in the source for at least two input classes and record the results here
- [x] Explore several seeds and file every real defect as its own issue
- [x] CI passes on the pull request

Done when: the test passes with its default seed, catches each removed input, and `check` and `check:assumptions` pass.

## Summary of Changes

Added `nx-rust/test/wrong-cache-hits.spec.ts` and documented its variables in `nx-rust/test/README.md`. A walk starts from a random combination of 37 settings and changes each one once, in random order. Nx's hasher keys `build`, `check`, `lint`, `test` and `fmt-check` of three crates in every state. Where states share a key, plain cargo runs each of them from an empty target folder, and artifact content, diagnostics, test output and rustfmt output must match. States are compared across walks too. The comparison uses neither the plugin's executors nor its list of inputs. Only its lockfile task runs, to update `Cargo.lock` as in a real run.

The default run has two walks (seeds 20270001 and 20270020): 78 states and 274 comparisons, 51.5 s alone on the machine and 42.6 s on four cores with CI's variables. In the two walks together, every setting has an edit after which cargo gave another result.

Each input below was removed from `nx-rust/src/graph/inputs.ts` for one default run and put back. All five runs failed as they should:

| Removed input | Wrong hits reported |
| --- | --- |
| `.cargo/config.toml` | 9 |
| Declared `fileInputs` | 30 |
| `RUSTFLAGS` | 15 |
| rustc version probe | 7 |
| Path crates without a project | 23 |

The version probe escaped the first table, in which no default walk changed the toolchain through the environment alone. The setting was split into a file and a variable. With the path crates removed, `NX_RUST_CACHE_HITS_SEED=20270001` alone reported the same edit 26.

Exploration: 14 walks with an earlier table found nxr-j675ja, a wrong hit after an edit behind a linked `.cargo/config.toml`, which a run of the real `nx` confirmed. That one setting is left out with a comment that names the issue. 20 walks with the next table and 36 with the final one (seeds 20270000 to 20270035) found nothing else.

Not covered: the Nx daemon, restored outputs, `doc`, nextest, napi and wasm targets, the `hakari` and `cargo` strategies, target options, and `CARGO_BUILD_WARNINGS`.

Checks: the spec with cargo stable beside 1.98, and beside 1.91.0 without clippy and rustfmt as CI installs it; `pnpm run check`; `pnpm run check:assumptions`. The full unit and end-to-end suites did not run locally. CI on the pull request covers them.
