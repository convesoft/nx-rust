---
title: Reject changes that narrow inferred Rust target coverage
status: done
type: bug
tags:
  - backlog
related:
  - nxr-2vzmt5
discovered_from: nxr-vnb0ph
created_at: 2026-11-15T13:36:48Z
closed_at: 2026-12-15T09:51:52Z
---

The maintainer resumed this work on 15 December 2026 to fix confirmed losses and keep harmless overrides. On 15 November the maintainer chose a graph error for narrowing `targetDefaults`. The native planner experiment at 2b2d371 and unfinished follow-up bb90deb never landed. See nxr-2vzmt5 for the cases and costs.

- [x] Reproduce stale hits after a source edit with a negated pattern and a named input containing one. Check narrowed outputs too.
- [x] Compare what Nx actually hashes in both plugin modes. Cover `dependencies: false`, a dependency redefining `^default`, harmless exclusions and absent inputs.
- [x] Reject actual losses from defaults or later plugins and identify their source. Preserve deliberate file overrides and harmless changes.
- [x] Check the executor-wide `production` case for `Cargo.lock`, added graph edges, planner availability and graph time. Record unresolved limits against the risk.

See `REQ-TARGET-DEFAULT-GUARD`, `RISK-GUARD-HASH-PLAN`.

## Reproduction on 15 December 2026

With the built plugin at 04f193b, Nx 24.0.6, the daemon off and `subfolder-workspace`, both settings of `NX_ISOLATE_PLUGINS` gave the same results.

- Set `targetDefaults.check.inputs` to `["...", "!{projectRoot}/src/**/*"]`, directly or with the exclusion in a named input. Run `nx run api:check`, add `compile_error!("broken marker");` to `rust/crates/api/src/lib.rs` and repeat. Nx replayed success. Adding `--skip-nx-cache` failed with the marker.
- The two later-plugin cases from nxr-2vzmt5 also replayed success. With `dependencies: false`, edit the API source. With a narrower `default` on model, edit `rust/crates/model/src/lib.rs` instead.
- Add a binary to api and set `targetDefaults.build.outputs` to `["...", "!{workspaceRoot}/rust/target/debug/api"]`. Run `nx run api:build`, delete the program and repeat. The hit succeeded without restoring the program.
- Nx's HashPlanInspector retained the API source with both harmless exclusions from nxr-2vzmt5. Adding `production` that includes `default` dropped the workspace project's explicit `Cargo.lock` input in a planner probe.

## Summary of Changes

The guard compares Nx hash plans for suspect exclusions and changed dependency inputs. It compares resolved build paths with output exclusions before a build has created the files. It reports the responsible default or plugin and examples of lost files. It preserves deliberate project-file changes. A list comparison alone missed the dependency case and rejected exclusions that Nx ignores.

On Linux with Nx 24.0.6 and Cargo 1.100.1, the rebuilt plugin blocked the four source losses, the missing executable and the executor-wide loss of Cargo.lock in both plugin modes. A harmless workspace exclusion allowed the run and both normal and forced checks failed after adding the compile error. All 25 output patterns agreed with real Nx cache restores. A separate two-artifact check confirmed that `debug/!(api)` keeps api but loses api.wasm, while `debug/!(api|api.wasm)` preserves both.

A direct planner probe retained the API source when inputs were absent. An added implicit edge brought in the model manifest. Graph creation cannot see edges supplied concurrently by other plugins. A missing inspector blocks a suspected loss and leaves ordinary graphs usable. RISK-GUARD-HASH-PLAN records the remaining limits.

Five interleaved pairs of cold `nx show projects --json` runs on 300 crates returned 301 projects each, with the daemon, graph cache and plugin isolation off. Median times before and after the guard were 5.09 and 5.10 seconds without overrides and 6.67 and 7.67 seconds with a harmless check exclusion across the workspace. These two series preceded the final suffix and consumer refinements. A deliberate named input override on a project with 150 consumers took 5.08 and 5.91 seconds on the final comparison.

The focused target-defaults suite passed all 56 tests. `pnpm nx run-many -t build lint test` passed with 1,168 tests and 43 skips. `pnpm nx e2e nx-rust-e2e` passed all 23 tests. The built-plugin graph, cache, batch and test drives, `pnpm nx format:check --all`, Mara schema and project validation, and `pnpm zban check` passed.
