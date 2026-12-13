---
title: Validate nx-rust on a real mixed repository
status: todo
type: task
tags:
  - validation
parent: nxr-nm0jd6
created_at: 2026-11-12T18:20:01Z
---

Choose a repository with the maintainer where JS or TS consumes a Rust crate. Record the revision, toolchains, pipeline, comparison periods and results here. The original checks are in the outcome section of verification.mara.md at c48a27ef.

- [ ] Run one `nx affected` command for both languages. Limit Rust-specific pipeline steps to installing tools and caching the build directory.
- [ ] Over at least 20 pull requests, verify the right Rust tasks run without manual help. Compare typical Rust wall time to a tuned plain Cargo pipeline with a warm build directory. Investigate any slowdown or selection error.
- [ ] Ask Rust developers what changed. Check for generated crate files, `project.json` and Nx-only settings outside `nx.json` and Nx metadata. Switch between Nx, Cargo and rust-analyzer check-on-save without rebuilding unchanged code.
- [ ] For at least 30 days, compare every cached Rust target on main nightly with a cache-disabled run of the same commit. Require no cached success that fails on rerun except known flaky tests.
- [ ] Trace every mismatch to the missed input or documented flake. Record evidence and file shortfalls. Update affected contracts if the findings change them.

See `GOAL-ONE-MONOREPO`, `GOAL-FAST-FEEDBACK`, `GOAL-CARGO-NATIVE`, `GOAL-TRUSTED-CACHE`.
