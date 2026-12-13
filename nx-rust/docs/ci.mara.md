# Continuous integration

Run all Rust tasks of a pipeline on one runner. You can distribute JS tasks.

## Cache two things in two places

| What                             | Cached by                             | Key                                            |
| -------------------------------- | ------------------------------------- | ---------------------------------------------- |
| Task results and final artifacts | Nx, locally or through a remote cache | The task's inputs ([Caching](caching.mara.md)) |
| Cargo's build directory          | Your CI system's cache                | Lockfile and toolchain                         |

Nx never stores the build directory. Without a warm build directory every
pipeline compiles all dependencies from scratch, and the `workspace-build`
feature-unification strategy in particular depends on it
([Batching and features](execution.mara.md)).

A pull request pipeline then needs one step:

```sh
nx affected -t lint test build
```

Every job that runs `nx` needs cargo, also a job that only builds JS projects,
because Nx asks Cargo for the crates when it builds the project graph
([Setup](setup.mara.md)).

Set `NX_RUST_LOCKED=true` in pipelines. Every cargo command that a task runs
then passes `--locked` and fails if `Cargo.lock` is out of date, instead of
updating it as plain cargo would. The exceptions are `update`, because changing
the lockfile is its job, and `fmt` and `fmt-check`, because `cargo fmt` rejects
`--locked`.

A task that Nx restores from the cache runs no cargo at all, and locked mode is
not part of its key. The `lockfile` task of each workspace is not cached,
though, and passes `--locked`: every run in which it runs fails on an outdated
`Cargo.lock`, even when every crate task is restored. A job that runs only
`fmt` or `fmt-check`, excludes task dependencies or runs no Rust task does not
check the lockfile. To check it there as well, run a command of its own in
each workspace, outside Nx:

```sh
(cd rust && cargo metadata --format-version 1 --locked > /dev/null)
```

It fails on an outdated `Cargo.lock` without changing it and compiles nothing.
It resolves the workspace's dependencies, so like a build it needs the
registry or a filled Cargo home.

To fail a pipeline on compiler and clippy warnings without changing what
developers get, set `CARGO_BUILD_WARNINGS=deny` in it; Cargo honours it from
1.97 on. The variable is part of the cache key, so a result that passed
elsewhere with warnings allowed is not reused
([Targets](targets.mara.md#warnings)).

## The coverage baseline

This section applies only with `affectedTests` on ([Testing](testing.mara.md)).
Selecting affected tests needs per-test coverage data from a commit of the main
branch, and the plugin's record of the context it was collected in. The
workspace project's `coverage-baseline` target makes both:

```sh
nx run rust:coverage-baseline
```

It runs `cargo affected collect -- --workspace --no-fail-fast` in the workspace
root, with the cargo options you give the target, and writes
`target/affected/coverage.db` and, beside it, `target/affected/nx-rust-context.json`.
cargo-affected refuses a working tree with uncommitted changes, so collect on a
clean checkout. The main pipeline maintains the baseline:

1. Restore the database and the record from the previous main run.
2. Run the full `test`. Nx's cache limits it to the crates that changed.
3. Run `coverage-baseline`, which re-collects only affected and new tests.
4. Save the database and the record to the CI cache, keyed by commit.

The main pipeline does not set `NX_RUST_TEST_MODE`, so in CI its tests run in
mode `full`.

A pull request pipeline sets `NX_RUST_TEST_MODE=affected` and restores the
database and record for its base commit. Those of an earlier main commit also
work; the diff is then wider and more tests are selected. A pipeline that
forgets the variable runs the full suite, which is slower but never wrong.

The target uses `collect --diff` only when the previous database is usable,
the recorded context matches, and the oldest collection is within
`fullCollectThreshold` commits of `HEAD`. A changed lockfile, manifest,
compiler, `RUSTFLAGS`, or build target can force a full collection. The
target reports the reason.

Match `features`, `allFeatures`, `noDefaultFeatures`, `profile`, target triple,
environment inputs, and runtime inputs to the test run. Set options in
`[workspace.metadata.nx.project.targets.coverage-baseline.options]` or on the
command line.

Each collection uses one environment for the workspace. Nx loads `.env.test`
for `test` but skips it for `coverage-baseline`. If you declare `TEST_MODE` in
`envInputs` and set it only in the repository's `.env.test`, every test task
that reads that value runs its full suite. To let those tasks use the
baseline, pass the same value to the collection.

```sh
TEST_MODE=shared nx run rust:coverage-baseline
```

You can also put the shared value in the repository's `.env`. If a crate's
`.env.test` gives `TEST_MODE` a different value, its test task runs the full
suite and names `TEST_MODE` in the reason. Crates whose inputs match can
still use the baseline.

Save and restore both files together. A failed or interrupted collection
leaves no valid context record, so pull requests run the full suite until
the next successful collection.

A worked example for GitHub Actions, for a workspace in `rust/` whose
workspace project is `rust`:

```yaml
# .github/workflows/main.yml, on push to main
- uses: actions/cache/restore@v4
  with:
    path: |
      rust/target/affected/coverage.db
      rust/target/affected/nx-rust-context.json
    key: coverage-${{ github.sha }}
    restore-keys: coverage-
- run: pnpm nx run-many -t test
- run: pnpm nx run rust:coverage-baseline
  env:
    CARGO_BUILD_JOBS: "4"
    NEXTEST_TEST_THREADS: "4"
- uses: actions/cache/save@v4
  with:
    path: |
      rust/target/affected/coverage.db
      rust/target/affected/nx-rust-context.json
    key: coverage-${{ github.sha }}

# .github/workflows/pr.yml, on pull_request
- uses: actions/cache/restore@v4
  with:
    path: |
      rust/target/affected/coverage.db
      rust/target/affected/nx-rust-context.json
    key: coverage-${{ github.event.pull_request.base.sha }}
    restore-keys: coverage-
- run: pnpm nx affected -t test
  env:
    NX_RUST_TEST_MODE: affected
    NEXTEST_TEST_THREADS: "4"
```

More parallel jobs use more memory. The example caps build jobs and test
threads at four. Match `NEXTEST_TEST_THREADS` in both pipelines because the
context includes all `NEXTEST_*` variables. `CARGO_BUILD_JOBS` can differ.
Restore only the database and context record. The fallback keys can return
an older baseline, which widens the diff.

Collection runs tests under instrumentation on each main commit. It can cost
more than selection saves, especially when integration tests use binaries or
shared files. Measure collection, transfer, and test time for representative
changes before enabling selection.

```sh
nx run rust:coverage-baseline   # on main, in a clean checkout
# Commit a representative change, then time both modes before updating coverage.
NX_RUST_TEST_MODE=full nx affected -t test --base=HEAD~1 --head=HEAD --skip-nx-cache
NX_RUST_TEST_MODE=affected nx affected -t test --base=HEAD~1 --head=HEAD --skip-nx-cache
nx run rust:coverage-baseline   # measure the update cost on main
ls -l rust/target/affected/coverage.db
```

Match the options of your test runs. Check that the affected run reports a
selection. A fallback to the full suite measures no savings from selection.
The instrumented build lives in `target/affected/build` by default, so a
pipeline that caches `target` also caches that build.

| Option                 | Default | Use                                                                                                 |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `fullCollectThreshold` | `100`   | Maximum age of the oldest collection in commits before a full collection replaces `--diff`          |
| `fullCollect`          | `false` | Always collect into an empty database, for example on a nightly run                                 |
| `diffOnly`             | `false` | Keep the baseline when a full collection is necessary. Schedule a separate run with `--fullCollect` |
| `separateBuildDir`     | `false` | Use `target/affected/build` even when Cargo sets `build.build-dir`                                  |

Tests that overlap a baseline change run the full suite. A second collection
in the same checkout fails while the first is running. After an interrupted
collection, the next run can take over `target/affected/nx-rust-collect.lock`.
If that takeover also stops, a stale lock and `nx-rust-collect.lock.takeover`
can block the next attempt. When the error names both files, check that no
collection is running, then remove both. A lone takeover marker stays until someone removes it.

## Requirements

---

<a id="01M78FHG7FMF300FJ3R9NCWRAZ"></a>

### Maintain the coverage baseline on the main branch

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-BASELINE                                                     |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

With `affectedTests` enabled, `coverage-baseline` collects workspace coverage for
the current commit. By default it updates only affected and new tests when the
previous data is usable and within `fullCollectThreshold`. Otherwise it collects
the full suite. Failed or interrupted collections cannot supply a valid baseline.
