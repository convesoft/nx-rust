---
title: Drive nx-rust from a project verification skill with saved CLI evidence
status: done
type: task
related:
  - nxr-m7sbwe
created_at: 2026-12-14T16:52:26Z
closed_at: 2026-12-14T16:57:50Z
---

Provide an agent with a repeatable, isolated way to verify real Nx and Cargo behavior in this checkout and evaluate overlap with existing tests. Keep the existing suites in place until equivalent failure detection is proven.

- [x] Reuse the repository's fixtures and real CLI, with a read-only doctor, observable side effects and cleanup that keeps evidence.
- [x] Add a project-local skill, feature map and one pointer in AGENTS.md. Link the checks to REQ-INFERRED-PROJECTS, REQ-DEPENDENCY-EDGES, REQ-CACHE-OUTPUTS, REQ-INPUT-FILES, REQ-BATCHING and REQ-TEST-RUNNER.
- [x] Exercise the documented commands, check retained evidence after cleanup and explain the limits of replacing automated tests.

## Summary of Changes

Added verify-nx-rust with four independent terminal recipes and a read-only doctor. The executable reuses FixtureWorkspace, its Cargo logger and the built plugin. The project instructions point to the skill. Mara indexes the six verification markers.

Ran the documented build, doctor and all four recipes on Linux with Node 26.15.0, Nx 24.0.6 and Cargo 1.100.1. All passed. One run after the build took 6.05 seconds. Checked the five-node graph, ten Nx command records, executable content and hashes, Cargo invocations and the failing and repaired Rust test after the work directory was removed. The harness also retained the error and command log on a failed drive.

In a private build, adding api.d to the cache outputs made the cache recipe fail on the restored dependency record. In a separate private export, removing the native cdylib declaration let all four recipes pass while the native library restore case in wasm-build-outputs.spec.ts failed with ENOENT on libcore_lib.so. All four available cases in the unmodified spec passed. Keep the existing tests. The graph recipe overlaps the installed-package graph case but does not exercise installation. The batch recipe counts checks but does not test per-task error attribution. Use nxr-m7sbwe to measure repeated setup and prove equivalence before removing cases.

Serial build and lint including type checks, formatting, Mara schema and project validation, and zban check passed. The full unit and end-to-end suites and the macOS terminal path were not run locally. No production behavior changed.
