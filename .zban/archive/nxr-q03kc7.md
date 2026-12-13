---
title: Explain when a cache hit can replay an outdated warning
status: done
type: task
created_at: 2026-11-22T18:25:41Z
closed_at: 2026-12-13T16:05:57Z
---

The general advice in caching.mara.md and setup.mara.md implies every warning enters a key. The Cargo and rustfmt examples describe exceptions.

- [x] Correct both passages and link to the exceptions. Contrast an external path that changes a key with configuration Nx cannot hash. Verify the examples in `warnings.spec.ts` and `rustfmt-config.spec.ts`.
- [x] Explain when warnings appear or disappear with the daemon and when a hit can replay an earlier warning.
- [x] Check the other guides, `PLUGIN.md` and the package README for the same claim. Keep the change to guidance. Flag any contract conflict for review.

See `REQ-DIAGNOSTICS`, `GOAL-TRUSTED-CACHE`.

## Summary of Changes

Explained how the daemon refreshes graph warnings and how a cache hit can replay an obsolete warning or omit a new one. Contrasted the external Cargo artifact path with untracked Cargo and rustfmt settings. Corrected the rerun claim for target defaults. Checked the other guides, PLUGIN.md and both READMEs. No runtime or contract changes.

For review, REQ-INPUT-FILES covers applicable tool configuration broadly, while external rustfmt settings can change a result without changing its key. The guidance documents that existing limitation.

Passed `pnpm nx test nx-rust` with `--skip-nx-cache` and separate `--testPathPatterns` for warnings.spec.ts (33 tests, also under CI settings) and rustfmt-config.spec.ts (5 tests), using Nx 24.0.6, Cargo 1.100.1 and rustfmt 1.11.0. Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, Mara schema and project validation, `pnpm zban check` and link checks. Full Jest and end-to-end coverage runs in PR CI.
