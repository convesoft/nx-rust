# Verification

## How the plugin is tested

Run the suites one at a time. Both start Nx and Cargo processes.

```sh
pnpm nx run-many -t build lint test
pnpm nx e2e nx-rust-e2e
```

Unit tests use fixture workspaces to check project graphs, Cargo calls, and
outputs. Cache tests change one input and compare hashes from Nx. Release
tests publish to local registries. The end-to-end suite installs the built npm
package in a fresh workspace and runs Nx against it.

Tests that need nextest, cargo-affected, cargo-hakari, or wasm-bindgen can skip
locally. CI supplies the tools and runs on Linux. It sets
`NX_RUST_FAIL_ON_SKIPPED_TESTS=true`, with which a unit test run fails and
names each skipped test. The end-to-end jobs cover
stable Cargo and 1.91.0. [macOS coverage is pending](decisions.mara.md#risks).

## Find a check

Run these commands at the repository root.

```sh
pnpm mara --no-daemon query view enforcement-map --limit 100
pnpm mara --no-daemon query execute enforcement-links --id REQ-CACHE-OUTPUTS
```

The map counts links to static checks and tests. The second command locates
the declarations for one contract. A link tells you where to look. Only a
test run tells you whether a check passed.
