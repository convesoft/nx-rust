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

`collect --diff` keeps the coverage of tests that it does not select at the
commit where it was collected, and affected runs compare with that commit. A
change that [coverage cannot narrow](testing.mara.md#affected-tests) would
then make every later run take whole crates. The target therefore collects
everything, and names the files, where such a change was committed since that
collection:

- a file that is no Rust source but an input of the tests, such as a fixture
  or a manifest. [Comments of the root manifest](testing.mara.md#affected-tests)
  do not count
- a build script, proc-macro source or a file that `fileInputs` declares
- a deleted or renamed Rust file, or one without coverage. Whether a new file
  has coverage shows only after `--diff`, so the target can run both.
- without [coverage of started binaries](#coverage-of-started-binaries), an
  input of a crate with a binary, where tests of another crate can start it

Such a full collection happens once for each change, except in a Cargo
workspace below the top of its git repository: there, tests whose coverage
cargo-affected can never read make each run without changed files collect
everything. If the collection fails, the earlier baseline stays in use. With `diffOnly` the target runs `--diff` and warns
instead. Crates with `affectedTests = false` do not count. A change that makes
only the integration tests of a binary's own crate run does not count either,
nor do tests selected by a `[[workspace.metadata.affected.rule]]`.

In a Cargo workspace below the top of its git repository, a change from
cargo-affected 0.4.1 to a build with
[max-sixty/cargo-affected#170](https://github.com/max-sixty/cargo-affected/pull/170),
or back, also needs a full collection, because the two name files from
different folders. Affected runs take the full suite until then. The target
collects everything once the changed files show the other build. Pass
`--fullCollect` to do it at once.

Under a nextest profile that `NEXTEST_PROFILE` names, the target passes the
names of the tests to collect to `collect --diff` as `-E` filtersets.
cargo-affected puts its selection into the `default` profile only, so a
`default-filter` of the named profile would otherwise make nextest run every
test. A test of the same name in another crate runs as well.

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

A failed `--diff` keeps the baseline in one case: cargo-affected ends `collect --diff` with an
error of its own, such as "refusing to overwrite stored coverage", and the
stored coverage is as it was before. That happens where the only tests to collect are
ones whose coverage cargo-affected can never read, for example because they
kill the binary they start. The target still fails, but affected runs go on
using the previous baseline.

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
```

More parallel jobs use more memory. The example caps build jobs and test
threads of the collection at four. `CARGO_BUILD_JOBS`, `NEXTEST_TEST_THREADS`,
and `NEXTEST_RETRIES` can differ between the collection and a test run, unless `envInputs` or `runtimeInputs` reads them. Match every
other `NEXTEST_*` variable, such as `NEXTEST_PROFILE`, because the context
includes it.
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

| Option                   | Default | Use                                                                                                  |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------------------- |
| `fullCollectThreshold`   | `100`   | Maximum age of the oldest collection in commits before a full collection replaces `--diff`           |
| `fullCollect`            | `false` | Always collect into an empty database, for example on a nightly run                                  |
| `diffOnly`               | `false` | Never collect everything. Schedule a separate run with `--fullCollect`                               |
| `separateBuildDir`       | `false` | Use `target/affected/build` even when Cargo sets `build.build-dir`                                   |
| `executableCoverage`     | `false` | Let coverage select the tests that start a workspace binary ([below](#coverage-of-started-binaries)) |
| `skipDependencyCoverage` | `false` | Build registry and git dependencies without instrumentation ([below](#cheaper-collections))          |

Tests that overlap a baseline change run the full suite. A second collection
in the same checkout fails while the first is running. After an interrupted
collection, the next run can take over `target/affected/nx-rust-collect.lock`.
If that takeover also stops, a stale lock and `nx-rust-collect.lock.takeover`
can block the next attempt. When the error names both files, check that no
collection is running, then remove both. A lone takeover marker stays until someone removes it.

### Cheaper collections

cargo-affected instruments every crate and then discards the coverage of
registry and git dependencies. `skipDependencyCoverage` leaves the
instrumentation out of those crates:

```toml
# rust/Cargo.toml
[workspace.metadata.nx.project.targets.coverage-baseline.options]
skipDependencyCoverage = true
```

Workspace members, `path` dependencies and vendored sources stay instrumented.
So does a registry or git crate that depends on one of these, as through
`[patch]`, because it compiles generic and inline code of that crate. Selection
stays the same. In a repository with 1,052 tests, a similar
wrapper cut the test time of a collection from 325 s to 168 s at eight test
threads.

The target sets `RUSTC_WRAPPER` for the collection only, so test runs still
match the baseline's context. A wrapper that the repository names in
`RUSTC_WRAPPER`, `CARGO_BUILD_RUSTC_WRAPPER` or `build.rustc-wrapper`, such as sccache, keeps running
behind it. Tests that run Cargo during the collection see the plugin's
wrapper and build directory. Intermediate files go to
`target/affected/build-local`, whatever
`separateBuildDir` or Cargo's `build.build-dir` say. The first run after you
turn the option on or off collects everything.

### Coverage of started binaries

By default, a change to an input of a crate with a binary runs all its
integration tests and all tests of the crates that can start the binary. Set
`executableCoverage` to run only the tests that cargo-affected selects:

```toml
# rust/Cargo.toml
[workspace.metadata.nx.project.targets.coverage-baseline.options]
executableCoverage = true
```

It needs a cargo-affected with
[max-sixty/cargo-affected#183](https://github.com/max-sixty/cargo-affected/pull/183).
Version 0.4.1 on crates.io does not have it, and builds that do can report the
same version.

With the option you state that every workspace binary that a test starts:

- is the one that the collection built, as `CARGO_BIN_EXE_<name>` names it, not
  one from `cargo run` or a fixed path such as `target/debug/<name>`;
- keeps `LLVM_PROFILE_FILE` in its environment, so the test does not start it
  after `env_clear()`;
- exits normally. A process that a signal stops, or that replaces itself with
  `exec`, records nothing.

Coverage misses a test that breaks one of these rules, and a change to the
binary can then leave it out. Set `affectedTests = false` for a crate with
such tests, and its whole suite runs:

```toml
# rust/crates/server/Cargo.toml
[package.metadata.nx.targets.test.options]
affectedTests = false
```

The first run with the option collects everything. The record then names the
crates for which the baseline shows that tests started each of their binaries,
and the test's cache key holds these names. The target warns about every other
crate with a binary, and changes to its inputs still run all tests that can
start it. So does a crate that reaches the binary only through a build
dependency or a file input: its tests keep running in full.

Another cargo-affected executable makes the next run collect everything. A
version manager's shim hides such a change, so run the target with
`--fullCollect` after you change the version behind it. Do the same after you
add the first test that starts a binary.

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
Where cargo-affected ends an update with an error of its own and has stored
nothing, the target fails and the previous baseline stays valid, unless a full
collection follows.

Where an update would leave affected runs taking all tests of a crate, or the
full suite, for a committed change that a full collection takes out of their
range, the target collects the full suite and names the files. If that
collection fails, the target fails and the earlier baseline stays valid. With
`diffOnly` the target updates and warns.
