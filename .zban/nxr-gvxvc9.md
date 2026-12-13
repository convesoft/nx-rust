---
title: Detect one Cargo workspace split between two separately installed nx-rust aliases
status: todo
type: bug
discovered_from: nxr-224get
created_at: 2026-12-13T18:17:35Z
---

Nx 24.0.6 accepts two entries for the same Cargo workspace when the aliases point to separate copies of the compiled plugin. In the standalone-crate fixture, link node_modules/rust-alias to the compiled package and copy that package to node_modules/rust-second. Keep the canonical executor installed. Configure the plugins as follows.

```json
[
  { "plugin": "rust-alias", "include": ["rust/Cargo.toml"] },
  { "plugin": "rust-second", "include": ["rust/crates/**"] }
]
```

With NX_ISOLATE_PLUGINS both true and false, nx show projects exited 0 and listed api and rust. The member entry warned that no entry received rust/Cargo.toml and disabled caching. Each copy recognizes only its own entry point. When both aliases instead receive the same crate, a later check can reject replaced runtime inputs, which masks the missed overlap.

- [ ] Reject separate aliases that receive the root and a member of one workspace in both plugin modes. Name both entries.
- [ ] Keep aliases for disjoint workspaces working. Preserve the same-copy cases in the installation suite.

See REQ-MULTI-WORKSPACE and REQ-INFERRED-PROJECTS.
