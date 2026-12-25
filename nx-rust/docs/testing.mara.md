# Testing

Every crate has one `test` target. Choose Cargo or nextest for the workspace.
With nextest, you can also select tests by coverage.

```sh
nx test api
nx affected -t test
```

## Options

| Option          | Values             | Default | Meaning                                                                                                                               |
| --------------- | ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `testRunner`    | `cargo`, `nextest` | `cargo` | Plain `cargo test`, or [nextest](https://nexte.st)                                                                                    |
| `affectedTests` | `true`, `false`    | `false` | The workspace uses test selection with [cargo-affected](https://github.com/max-sixty/cargo-affected). Needs `testRunner = "nextest"`. |

```toml
# rust/Cargo.toml
[workspace.metadata.nx]
testRunner = "nextest"
affectedTests = true
```

Set both options in the [plugin configuration](configuration.mara.md#all-settings)
for all workspaces or in `[workspace.metadata.nx]` for one workspace.
Graph creation fails if you enable `affectedTests` without nextest.

To opt out of selection for one run, pass `--affectedTests=false`.
To opt out for a crate, set its target option.

```toml
# rust/crates/legacy/Cargo.toml
[package.metadata.nx.targets.test.options]
affectedTests = false
```

Setting the option to `true` in a workspace without `affectedTests` fails when
the graph is created, and `--affectedTests=true` on the command line fails the
task before cargo runs: the workspace setting turns selection on.

Doctests run when nextest is the runner, except for a task whose `test` option
names one test target ([One test target](#one-test-target)): the plugin runs `cargo test --doc` after
nextest. In affected mode, selection runs first. With the Cargo runner, the
number of steps depends on the [feature strategy](execution.mara.md#feature-unification).
Where a test fails or nextest ends the run early, a further call,
`cargo nextest list`, tells which tests the run was to run, so that a crate
whose tests never ran, as after a global timeout or an interrupt, does not
pass.

nextest is yours to install; a `test` task that needs it and does not find it
fails before cargo runs and says how to get it, and `nx add` reports it as
well. Each task's output shows nextest's lines for its own crate's tests, the
lines on the whole run, such as how many tests your configuration skipped, and
how many of its crate's tests ran:

```text
    Starting 4 tests across 4 binaries (1 test and 7 binaries skipped, including 1 test via profile.default.default-filter)
        PASS [   0.003s] (3/4) a tests::a_unit_test
     Summary [   0.003s] 4 tests run: 4 passed, 1 skipped
a:test: nextest ran 2 tests of a, as its JUnit report shows.
```

Under the `workspace-build` strategy a group runs only its own test binaries,
through a small runner that the plugin passes to cargo, and the doctests of the
whole workspace, of which it keeps its own results; a runner that you
configured for your host makes each crate's tests run on their own instead
([Tests under `workspace-build`](execution.mara.md#tests-under-workspace-build)).

## JUnit reports

With nextest, each `test` task keeps the JUnit report of its crate in Cargo's
artifact directory, whether the crate shared its nextest run with others or not:

```text
<artifact directory>/nx-rust/junit/<crate>.xml     # rust/target/nx-rust/junit/api.xml
```

A configuration of `test` has a folder of its own, so `nx test api -c performance`
leaves the report of `nx test api` in place:

```text
<artifact directory>/nx-rust/junit/configurations/<name>/<crate>.xml
```

To read the reports of every configuration, search the folders below `junit` too,
as with `rust/target/nx-rust/junit/**/*.xml`. A test that ran in two
configurations is then in two reports. In the folder's name, a character other
than an ASCII letter, a digit, `_`, `.` or `-` is percent-encoded, and so are the
capitals of a name that differs from another only in case. A configuration that
Cargo metadata does not define, but only `nx.json`, a `project.json`, a
`package.json` or another plugin, writes to the file of the default run: define
it in the crate's or the workspace's Cargo metadata.

After `nx run-many -t test`, the files together hold every test that nextest
ran. A file holds:

- the test suites of the crate's own test binaries, as nextest wrote them;
- the suites of the setup scripts that ran, which are in the file of every
  crate of that run.

The `uuid` of the root element is nextest's run ID, so crates that shared a run
have the same one. Doctests are not in the reports, because Cargo runs them.

The report is an output of the task: Nx stores it and restores it with the
result. Each run of a crate's `test` replaces the file of its configuration, also one with `--test`
or with selected tests, and removes it first. No file therefore means that
nextest wrote no report in the last run, as where the build failed. A crate
without tests, or with none selected, has a report without cases.

| Setup                                                   | What changes                                                                                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The artifact directory lies outside the repository      | The reports are written there, but Nx cannot store them, so a result from the cache restores none. Run with `--skip-nx-cache`.                                               |
| Workspaces share an artifact directory, or nest theirs  | Each workspace in a subfolder of the repository has its own folder, such as `nx-rust/junit/tools/<crate>.xml` for the one in `tools`, with `configurations/<name>` below it. |
| `.config/nextest.toml` sets `junit.path` in the profile | nextest follows your setting, and the plugin keeps no reports of its own.                                                                                                    |

Only a `junit.path` of the profile that the run uses counts: the default profile,
or the one that `NEXTEST_PROFILE` chooses, which inherits from the default
profile. A path that only another profile sets changes nothing.

With your own `junit.path`, every nextest run writes the same file,
`<artifact directory>/nextest/<profile>/<path>` for a relative path, so after a command with several
groups it holds only the cases of the group that ran last. A result from the
cache does not restore it. Remove `junit.path` to get the report of every crate.
When you add the setting, delete `<artifact directory>/nx-rust/junit` once: Nx
does not remove an older report when it restores a result that has none.

The plugin uses the artifact directory that Cargo reported when Nx created the
graph. Where only a task's own `.env` file moves it, or a Cargo configuration
outside the repository changes while the Nx daemon keeps the graph, the reports
stay in the directory that the graph names. `nx show target api:test --json`
shows the path under `outputs`, and the folder in it as the option `junitFolder`,
which only the plugin sets. A run that gives it another value fails before Cargo
runs. That includes a `test` task that gets the option from a task in another
configuration, or in another workspace of a shared artifact directory, through
`"options": "forward"` in `dependsOn`: name the options that the task needs in
its own configuration instead.

## One test target

The `test` option runs one test target of the crate, such as the integration
test in `tests/performance.rs`, as cargo's `--test` does. It works with both
runners and with the other options of `test`, such as `profile`:

```sh
nx test api --test=performance                   # cargo test -p api --test performance
nx test api --test=performance --profile=release
```

Only that target runs: no unit tests, no other test targets and no doctests,
also with nextest, where the doctest step is left out. The value goes to cargo
as it is, so a glob pattern such as `perf*` runs every test target it matches,
and a name of which the crate has no test target fails the task with cargo's
error. To give a target a short command, set the option in a configuration of
`test` in the crate's table:

```toml
# rust/crates/api/Cargo.toml
[package.metadata.nx.targets.test.configurations.performance]
test = "performance"
profile = "release"
```

```sh
nx test api -c performance
```

The option is part of the task's cache key, so the result of one test target
is never restored for the whole suite, nor for another target. A task with the
option runs its crate in a cargo command of its own, also in a batch, and never
selects affected tests: in a workspace with `affectedTests` it runs the named
target as a full run does. With nextest, your configuration still applies to
it, so its default filter can leave out tests of the target, and a target
without tests passes.

A crate whose `build` you cache and that has a binary waits for that `build`
before its tests, also where its only test target has `test = false`, because
the option can run that target and cargo then rebuilds the binary for it.

Nx reads a value of digits only on the command line as a number, which the
option refuses before cargo runs, so `--test=123` fails: set such a name as a
string in a configuration or in the crate's table, as `test = "123"`.

## Affected tests

Enable `affectedTests` to add the `coverage-baseline` target to the workspace
project. It records per-test coverage for a commit and the context in which
cargo-affected collected it. Run the target in CI on the main branch or
locally with a clean working tree.

```sh
nx run rust:coverage-baseline        # the workspace project of rust/
nx test api                          # now selects against that baseline
```

Give the target the cargo options of your test runs, such as `features` or
`-c all-features`: a baseline collected with other features, or with other
values of the tests' environment inputs, makes every affected run take the
full suite ([Continuous integration](ci.mara.md#the-coverage-baseline)).

Each run of `test` in such a workspace is in one of two modes:

- **`affected`** runs the tests that cargo-affected selects against the
  coverage baseline for changed Rust code. Every other change runs all tests of
  the crates whose inputs hold it and of the crates that depend on them:
  `build.rs`, proc-macro source, toolchain files, `.cargo/config.toml`,
  non-Rust files and the files that `fileInputs` declares. A change to a crate
  with a binary also runs all tests of the crates that depend on it, because
  their tests may start the binary, unless
  [the baseline covers started binaries](ci.mara.md#coverage-of-started-binaries).
  A change to only comment lines and blank lines of the workspace's root
  `Cargo.toml` runs nothing more, unless that manifest is also a package. A test that reads the
  text of the file needs it in `fileInputs`.
  A baseline collected with other features,
  another profile or triple, or other values of the task's environment inputs
  runs the full suite.
- **`full`** runs the whole suite.

The plugin does not guess the mode from branch names. You choose it with the
`NX_RUST_TEST_MODE` environment variable, and without the variable the default
depends on where the run happens:

| Where        | `NX_RUST_TEST_MODE`  | Mode       |
| ------------ | -------------------- | ---------- |
| Your machine | not set              | `affected` |
| CI           | not set              | `full`     |
| Anywhere     | `affected` or `full` | As set     |

CI is whatever Nx itself treats as CI: the `CI` variable, or the variables the
common CI systems set. So local work gets selection without any setup, and a
pipeline that sets nothing runs everything. The usual arrangement:

- The pull request pipeline sets `NX_RUST_TEST_MODE=affected`.
- The main pipeline sets nothing and runs the full suite. Nx's cache limits
  that to the crates that changed, so main gets a full run once per code state.

Each task of such a run says what it runs and why: a subset, with the number
of tests that cargo-affected selected; all its tests, with the change that
coverage cannot follow; or no test, because no selected test and no such
change concerns its crate, in which case the task passes with its doctests.
A group of crates still takes one cargo-affected call, one nextest run and
one doctest run, and the nextest run is left out where no test is selected:

```text
basics:test: test mode affected:0aba1a08…, because NX_RUST_TEST_MODE is not set and Nx detects no CI.
basics:test: runs a subset of its tests for this change: 1 test of basics that cargo-affected selected against the coverage baseline 0aba1a08…. This result stands for affected mode only, never for the full suite.
consumer:test: runs all tests of consumer, because rust/crates/basics/src/math.rs changed, which is an input of runner, whose binary its tests can start.
macros:test: no test of macros is selected: …
```

If selection fails, the task explains why it ran the full suite. Common
causes include an absent or incompatible baseline, a changed runtime input,
a changed submodule, ignored inputs, and disagreement between Git and
cargo-affected. A pending `-wal` file or a baseline update after Nx computed
the key also forces a full run.

Install nextest, cargo-affected, and `llvm-tools`
(`rustup component add llvm-tools`). `nx add` reports missing tools.
Missing cargo-affected fails an affected run before Cargo starts and
produces a warning in full mode. `coverage-baseline` requires all three.

An affected run never stands in for the full run. One kind of change can pass
in affected mode and fail in full: code that another crate evaluates while it
compiles, such as a `const fn` used in a `const` or a `macro_rules!` macro,
leaves no coverage for that crate's tests, so a change to it selects only the
tests that run it. A build script that reads a Rust file of its own crate
needs that file in `fileInputs` for a change to it to run all of the crate's
tests.

For a one-off full run:

```sh
NX_RUST_TEST_MODE=full nx test api
nx test api --affectedTests=false   # the same suite, under a cache key of its own
```

Setting up the baseline in CI is described under
[Continuous integration](ci.mara.md).

## Why the cache stays honest

The key includes `full` or `affected:<baseline commit>`. A subset cannot
satisfy a full run or a run against another baseline. A full run can satisfy
an affected request when selection fails.

## Requirements

---

<a id="01M78FHG7F7FAB8GC789E3MHB9"></a>

### Run tests with cargo test or nextest

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-TEST-RUNNER                                                 |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Each crate has one `test` target. `testRunner` selects `cargo test` by default or
cargo-nextest. With either runner, `--test=<name>` selects only the named test
target and has a distinct cache key for each name.

---

<a id="01M78FHG7FWPF1WTP90ASPYEMV"></a>

### Run doctests whenever nextest is the runner

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-DOCTESTS                                                    |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

With nextest, a crate's `test` task requires both its tests and doctests to pass.
When `--test` names a test target, both runners skip doctests.

---

<a id="01M78FHG7FNTNJW0STSNNP2AF5"></a>

### Select affected tests inside the test target

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-AFFECTED-TESTS                                               |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

Graph creation rejects `affectedTests` without nextest and names both options.
With selection enabled, `NX_RUST_TEST_MODE` defaults to `affected` locally and
`full` in CI. A crate or a run can opt out with `affectedTests=false`. Each task
reports which tests it ran and why.

---

<a id="01MAKSFYTA8YHJCYKRW69P76D4"></a>

### Keep a JUnit report for each crate that nextest tests

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-TEST-REPORTS                                                 |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

After a nextest run, each crate's report is at a documented path and holds the
tests of no other crate. A later run of other crates, or of another configuration
from Cargo metadata, leaves it in place. A cache hit restores it, and no report of
another configuration, where the artifact directory lies inside the repository. The
repository's own `junit.path` takes precedence, and the plugin then keeps no
report.

---

<a id="01M78FHG7FS5MHY2P1ZPS6D403"></a>

### Never store a subset result under a full-suite key

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-TEST-MODE-KEY                                                |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

The `test` key distinguishes `full` from `affected` and identifies the baseline
commit in affected mode. Nx never restores a subset result for a full run or a
different baseline.

---

<a id="01M78FHG7F81B81DHEYS6QEQVS"></a>

### Widen the selection where coverage cannot see a change

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-SELECTION-SAFETY                                             |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Changes to build scripts, proc macros, toolchains, Cargo configuration, non-Rust
inputs, or declared files run every test of the affected crates and their
dependents. If the baseline or selection is unusable, the task runs the full
suite. A change to only comment lines and blank lines of the workspace's root
manifest does not count, unless the manifest is also a package or `fileInputs` declares it.
