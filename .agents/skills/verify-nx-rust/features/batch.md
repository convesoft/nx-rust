# Checking multiple crates

Compare the Cargo work behind two Nx checks with and without batching. See `REQ-BATCHING`.

## Sub-features

- `batch-share` runs both checks together.
- `batch-hit` reuses both results.
- `batch-separate` executes each task independently.

## How to get to it (user POV)

- Run `nx run-many -t check -p api model --output-style=static`.
- Append `--skip-nx-cache --batch=false` to force separate checks.

## Driving it with verify.cjs

Preconditions:

- The [baseline](README.md) gives both crates the same Cargo configuration with no per-task overrides.

Run `.agents/skills/verify-nx-rust/verify.cjs batch`.

- **Share.** Find both `api:check` and `model:check` in the first terminal transcript. Count one `cargo check`.
- **Replay.** The identical command shows cache hits for both tasks. Count zero checks.
- **Separate.** The final command uses both flags. Count two checks.

## Gotchas

- Disabling batching alone can reuse cached results. Keep the cache bypass on the third run.
- A separate `rust:lockfile` task can make Nx report three tasks for two projects.
