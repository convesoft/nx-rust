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

## Read the result of each test

Vitest writes the outcome and the line of each test to
`dist/vitest/nx-rust.json`, and those of the end-to-end tests to
`dist/vitest/nx-rust-e2e.json`. A run of a few files or of one shard reports
only its own tests, so run the full suites first. Then ask Mara whether every
test linked to a contract passed.

```sh
candidate=$(git rev-parse HEAD)
pnpm mara --no-daemon results read \
  dist/vitest/nx-rust.json dist/vitest/nx-rust-e2e.json \
  --reporter vitest --candidate "$candidate" --output dist/vitest/cases.json
pnpm mara --no-daemon query gate tests-passed --id REQ-CACHE-OUTPUTS \
  --input candidate="$candidate" --input test_case=@dist/vitest/cases.json \
  --complete test_case
```

Vitest leaves an error outside of a test out of the report, so check that the
run itself succeeded too.
