---
title: Recognize plugin aliases in a real .nx/installation workspace
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-e32xh4
discovered_from: nxr-gtxq18
created_at: 2026-11-20T13:24:33Z
closed_at: 2026-12-13T17:47:17Z
---

The bridge loads Nx from `.nx/installation`, but some plugin identity checks resolve aliases from the root only. Stand-in packages cannot exercise the Nx wrapper, graph worker and hasher together.

- [x] Resolve aliases from the installation first and fall back to the repository root. Check overlap detection, target defaults and plugin package identity.
- [x] Create a fixture with real Nx and the plugin installed only under `.nx/installation`. Run the wrapper, create the graph and verify a repeated build hits the cache.
- [x] Cover aliases in both plugin modes and retain the root-installation cases.

See `REQ-COMPATIBILITY`, `REQ-INFERRED-PROJECTS`, `REQ-TARGET-DEFAULT-GUARD`.

## Summary of Changes

Nx 24 searches `.nx/installation` before the root. The overlap check and the target defaults guard now share that search order and compare resolved entry points. An alias keeps the name Nx gives it for `filter.plugin`. Each workspace uses its own entry when hashing warning causes. A path that loads the root package keeps the root npm node as an input even when a separate installation exists.

Root-only alias lookup let Nx merge overlapping entries and hashed warnings for the wrong entry. Review showed that paths which select the root copy still need its npm input. A regression test failed at 17ff8ba until the original root identity check was restored. The final 11 passed. With plugin workers on and off, Nx's own `nxw.js` loaded the linked Nx and compiled plugin only under `.nx/installation`, inferred xtask and reused its build on the second run without a Cargo task call. No packages were published.

- Passed `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` serially for installation.spec.ts (11), nx-bridge.spec.ts (10), plugin-entries.spec.ts (12), caching.spec.ts (47) and target-defaults.spec.ts (118).
- Passed `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. The pull request's CI covers the full unit and end-to-end suites under the local memory constraint.
- Mara links cover REQ-COMPATIBILITY, REQ-INFERRED-PROJECTS, REQ-MULTI-WORKSPACE, REQ-TARGET-DEFAULT-GUARD and REQ-INPUT-FILES.

The wrapper and graph tests also check the dependencies Nx actually adds to fmt-check in both plugin modes. All 11 installation and 47 caching tests passed after review, as did build, lint, formatting, Mara validation and zban checks. The case where the graph and executor load different packages is tracked in nxr-224get.
