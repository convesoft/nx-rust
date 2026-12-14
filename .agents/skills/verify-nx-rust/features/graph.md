# Project discovery

See which projects Nx finds from Cargo manifests and how they depend on each other. See `REQ-INFERRED-PROJECTS` and `REQ-DEPENDENCY-EDGES`.

## Sub-features

- `graph-projects` lists crates and the workspace.
- `graph-edges` exports normal, build and development dependencies.

## How to get to it (user POV)

- Run `nx show projects --json`.
- Run `nx graph --file=graph.json` to export the project graph.

## Driving it with verify.cjs

Preconditions:

- The [baseline](README.md) is ready. The fixture has four members and no per-crate Nx configuration.

Run `.agents/skills/verify-nx-rust/verify.cjs graph`.

- **List.** Check the JSON from `nx show projects --json` for exactly `api`, `codegen`, `model`, `rust` and `testkit`.
- **Inspect.** The helper passes the absolute evidence path to `nx graph --file`. In `graph.json`, `api` lives at `rust/crates/api` and points to `model`, `codegen` and `testkit`. The workspace project `rust` points to all four members.

## Gotchas

- Project order can vary. The second command writes the graph to disk and prints its location.
- The workspace project counts as the fifth project even though the workspace root has no package.
