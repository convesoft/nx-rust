---
title: Detect one Cargo workspace split between two separately installed nx-rust aliases
status: done
type: bug
discovered_from: nxr-224get
created_at: 2026-12-13T18:17:35Z
closed_at: 2026-12-13T18:43:17Z
---

Nx 24.0.6 accepts two entries for the same Cargo workspace when the aliases point to separate copies of the compiled plugin. In the standalone-crate fixture, link node_modules/rust-alias to the compiled package and copy that package to node_modules/rust-second. Keep the canonical executor installed. Configure the plugins as follows.

```json
[
  { "plugin": "rust-alias", "include": ["rust/Cargo.toml"] },
  { "plugin": "rust-second", "include": ["rust/crates/**"] }
]
```

With NX_ISOLATE_PLUGINS both true and false, nx show projects exited 0 and listed api and rust. The member entry warned that no entry received rust/Cargo.toml and disabled caching. Each copy recognizes only its own entry point. When both aliases instead receive the same crate, a later check can reject replaced runtime inputs, which masks the missed overlap.

- [x] Reject separate aliases that receive the root and a member of one workspace in both plugin modes. Name both entries.
- [x] Keep aliases for disjoint workspaces working. Preserve the same-copy cases in the installation suite.

See REQ-MULTI-WORKSPACE and REQ-INFERRED-PROJECTS.

## Summary of Changes

Each installed copy now recognizes an alias that resolves to another copy's src/index.js or src/index.ts when its package name is @convesoft/nx-rust. Real paths alone missed separate installations. A matching path alone would also count unrelated plugins. The graph still resolves plugins installation first and hashes the graph and executor versions as in #120.

On 3d23e90 the new split-workspace test failed in both Nx modes. Nx showed api and rust and warned that no entry received rust/Cargo.toml. With the fix, nx show projects exits 1 and identifies plugins[0] with rust/Cargo.toml and plugins[1] with rust/crates/api/Cargo.toml. Two disjoint workspaces still infer api and xtask alongside an unrelated plugin with the same entry path. The same-copy cases passed. These checks cover REQ-MULTI-WORKSPACE and REQ-INFERRED-PROJECTS.

- Passed `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` serially for installation.spec.ts (20), plugin-entries.spec.ts (12), target-defaults.spec.ts (118) and plugin-version.spec.ts (8).
- Passed `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`.
- CI on this pull request covers the full unit and end-to-end suites because of the local memory limit.

CI shard 1 exposed an outdated assumption in shared-executables.spec.ts. The old test expected the graph to miss a shared executable across two separate installations. Reproduced that failure at 139af67. The graph now disables caching for both builds, the integration test that runs the binary and the shared doc folders. Both new alias cases failed with the old plugin-package.ts. A wrapper re-exporting the second copy still exercises the executor check before Cargo runs, for single and batch builds and the integration test. Updated the guide and diagnostic to explain that case. All 28 shared-executables and 20 installation tests passed serially under CI settings, along with build, lint, formatting, Mara schema and project validation, and zban checks.
