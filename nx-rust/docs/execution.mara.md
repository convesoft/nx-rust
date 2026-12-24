# Batching and features

Nx schedules one task per crate and batches compatible tasks by default.
Each group shares one Cargo call per step. Each crate keeps its own result,
terminal output, and cache entry. Cache hits skip the batch.

```sh
nx run-many -t test
```

```text
Nx tasks                       Cargo groups
  api:test   ┐
  core:test  ├─ rust/, default features, dev profile, host
  cli:test   ┘
  xtask:test ── tools/xtask/ (standalone crate)
```

The number of Cargo calls depends on the [runner](testing.mara.md#options)
and [feature strategy](#feature-unification). For example, a nextest run
also needs a doctest step unless you select a single test target.

If a cacheable Rust target depends on another task of the same executor,
for example through `build.dependsOn = ["...", "^build"]`, the plugin turns
off batching for that command. Nx 24 can otherwise recompute the key after
the batch, too late to check that its runtime inputs finished. Cache hits
still work. The hook matches target names across projects, and Nx applies
the switch to every plugin in the command. A command that uses the same
target names can therefore run extra Cargo calls. If the tasks still reach
a batch, the dependent task fails with instructions to use `--batch=false`.
With `--skip-nx-cache`, these tasks can share a batch.

## What forms a group

Tasks share a Cargo command only when they use the same workspace,
target, options, features, profile, triple, and environment. Differences
between crates' `.env` files can split a group.

Rust build scripts and tests receive neither `NX_TASK_TARGET_PROJECT` nor
`LERNA_PACKAGE_NAME`, even outside a batch. Use `CARGO_PKG_NAME` to identify
the crate.

[Feature unification](#feature-unification) keeps results independent of the
other tasks. These cases run one crate per command.

- With `hakari`, feature flags or a triple outside `.config/hakari.toml`
  can change which features Cargo enables.
- With `workspace-build`, a non-host triple can exclude members. For tests,
  a configured host runner takes precedence over the plugin's runner.
- With any strategy, [`--test`](testing.mara.md#one-test-target) selects one
  test target. A shared call could hide a crate with no target of that name.

While a batch runs, Nx starts no other task. JS tasks wait for the Rust batch.
Groups run in sequence even when `--parallel` would run them side by side.

## While a batch runs

A task's result appears when its group's cargo commands have ended, and one
group can take the whole run. So that you see that cargo is working:

- In Nx's terminal UI, the default in a terminal, the batch's pane shows
  cargo's lines as they arrive.
- In every other output style, the batch prints one line each time it starts
  a cargo command, such as
  `@convesoft/nx-rust: cargo test for api, core, cli (step 1 of 3)`.

These lines belong to no task: Nx does not store them, and a cache hit does
not replay them. Each task's own output, which Nx stores, is the same either
way. Under GitHub Actions, Nx holds back every line of a batch until the batch
has ended.

A Rust task that depends on a continuous task, such as a database that
`docker compose up` starts, runs in the batch. The one exception is a task
that waits (`waitFor: "ready"`) for a continuous task whose `readyWhen` is
`{ "signal": true }`: Nx gives such a task, run on its own, the server's URL
as `NX_READY_URL`, which it cannot give a batch, so the task fails and says
so. Run that command with `--batch=false`, or set `NX_BATCH_MODE=false` in the
root `.env` to run every task of the repository on its own, which turns
batching off for the tasks of every plugin.

## Two batches

`build`, `napi-build`, `wasm-build` and `doc`, whose files Nx stores, run through an
executor of their own, `@convesoft/nx-rust:cargo-outputs`; the other batched
targets run
`@convesoft/nx-rust:cargo`, also `test`, of which Nx stores at most a
[JUnit report](testing.mara.md#junit-reports). Nx batches each executor's tasks apart and stores a
batch only when it ends, so the `build` batch is stored before a `test` batch
that waits for it starts, and no `cargo test` can change what Nx stores for a
`build` ([Targets](targets.mara.md#tests-that-build-a-crates-binaries)). A
command that runs both kinds shows a batch for each. Each batch forms its own
groups: a `build` that runs one crate per group still runs in the `build` batch.

- A `targetDefaults` entry keyed by `@convesoft/nx-rust:cargo` does not reach
  `build`, `napi-build`, `wasm-build` and `doc`. Key it by `@convesoft/nx-rust:cargo-outputs` as well.
- `nx add` adds an empty entry for each executor of the plugin's targets,
  this one included, where `targetDefaults` has none
  ([Setup](setup.mara.md#adding-the-plugin)).

## When something fails

A task is reported successful only when cargo's output shows that its crate
passed.

- A task fails when its own crate fails in any of its group's cargo calls, the
  doctests included, or when a crate it depends on does not compile.
- `build`, `check` and `lint` keep going after an error, so every task whose
  crate does not need the broken one still gets its own result.
- Under `workspace-build`, cargo also compiles crates you did not ask for. If
  one of those fails in a `build`, `check` or `lint` run and nothing you asked
  for depends on it, you get a warning, and no task fails.
- A failing test does not stop the others, so every other `test` task of the
  group still gets its own result.
- A compile error stops a test run before any test runs, because cargo cannot
  keep going there. Every `test` task of the group then fails, and the message
  names the crate that did not compile and says that the other crates' tests
  were not run.
- Under `workspace-build`, a test run compiles the tests and libraries of
  every crate of the workspace. So a compile error in a crate you did not ask
  to test also fails every `test` task of the group, while `check` only warns
  about it.

Known limit: Nx 24 does not tell a batch about `--nx-bail`. Where a group
fails, the later groups of the same batch still run, apart from tasks whose
dependency failed, and Nx stores their results as in any run, so not with
`--skip-nx-cache` and not for targets that are not cached. Nx stops the
command only once the batch has ended. To stop closer
to the first failure, run the command with `--batch=false`, so that Nx
schedules each task on its own.

### Two builds of one crate into one folder

Two `build` tasks of one crate in one command whose outputs name one folder,
the same artifact directory, triple and profile, such as the crate's `build`
beside its `build` in another configuration, would overwrite each other's
files. Whenever at least one of them runs, every such task that runs fails
before cargo starts, and the message names the tasks and the folder. Run them
in separate commands, so that the tasks of each command, with every task they
depend on, hold only one of the builds: a target that depends on both brings
both into one command.

Known limit: where Nx restores all of them from its cache, as after each ran
in a command of its own, no task runs and none fails. Nx writes the files of
each restored entry and removes none, so at each path the folder holds the
file of the build restored last, and a file that only the other
configuration builds, such as a binary with `required-features`, stays. A
command of its own does not clear such a file either: a `build` stores every
file at a path it declares, also one that an earlier build left there, and a
cache hit restores it. A task that reads the folder should read only the
files it needs.

## Dotenv files

Nx gives a task the variables of its dotenv files, such as `.env` in the
crate's folder or `.env.test` at the root, and the plugin gives cargo exactly
those, in a batch as when the task runs on its own. Before cargo runs, it
checks that the files give the same values in every way of running the task.
Where they might not, the task fails, and the message says what to change:

| The task fails where                                                                                                                                                                                                                 | What to do                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A value refers, also through other values, to a variable that Nx sets differently depending on how the task runs, such as `FORCE_COLOR`                                                                                              | Remove the reference                                                                                                                                                           |
| A dotenv file defines `NX_LOAD_DOT_ENV_FILES`                                                                                                                                                                                        | Remove the definition from that file. To switch the loading of dotenv files off, set `NX_LOAD_DOT_ENV_FILES=false` in the environment of the `nx` command: in your shell or CI |
| `DOTENV_KEY` is set and a vault exists: `.env.vault`, `.local.env.vault` or `.env.local.vault` at the root, even without the plain file, or beside a task file                                                                       | Remove the vault, or unset `DOTENV_KEY` for the command                                                                                                                        |
| A value holds a dynamic or ambiguous `$` form from which the static check cannot tell which variables Nx looks up (such as `${X${Y}}`, `$${NAME}`, `$&` in a referenced value, or an unbraced reference that can join adjacent text) | Use plain `$NAME` or `${NAME}` references with static variable names, brace unbraced references before following text, or escape literal `$` as `\$`                           |
| The installed Nx lacks or has changed a part that the dotenv check reads                                                                                                                                                             | Use an Nx version that `@convesoft/nx-rust` supports                                                                                                                           |

If you use dotenv vaults, unset `DOTENV_KEY` **before starting Nx**.
For example, run `env -u DOTENV_KEY nx run-many -t test`. Nx can load
raw vault variables into its own process before nx-rust refuses the task.
Later tasks and batches can inherit those variables. Refusing the task
does not undo changes to the parent environment.

A command override such as `\$ $A` keeps the first dollar literal. In
`\$AEXECUTOR $A`, however, Nx can replace the first `$A` even though you
escaped it. With `A=x$NX_FORKED_TASK_`, the replacement forms a reference
to `$NX_FORKED_TASK_EXECUTOR`. Write `A=x${NX_FORKED_TASK_}` to keep the
variable name separate from the following text.

The check also covers escaped references introduced by substitution.
For example, with `K=\$AEXECUTOR` in the file, `V=${K} $A` has the same
risk. The check can refuse a later reference even when its name differs
from the escaped one. For command overrides, a batch can reject an
ambiguity that a single task accepts because Nx removes the backslash
before the single executor checks the override.

You can refer to a variable in its own definition. When `RUSTFLAGS` is
unset, this example adds `/opt/app/lib` to the library search path.
If you set `RUSTFLAGS=-Dwarnings` on the command, Nx keeps that value
and ignores the whole `RUSTFLAGS` line.

```dotenv
RUSTFLAGS=${RUSTFLAGS} -L $LIB_DIR
LIB_DIR=$PREFIX/lib
PREFIX=$ROOT
ROOT=/opt/app
```

If a reference leads back to a variable through another definition,
the plugin assumes the cycle can supply an escaped dollar. It can refuse
a later unbraced reference even when the cycle produces no escape. Break
the cycle or brace the reference that could join the following text.

## Feature unification

Cargo merges the features of shared dependencies across whichever crates are
built together. If the plugin simply built "whatever is affected", that set
would change on every run: dependencies would be rebuilt again and again, and a
crate's result would depend on what else happened to be in its batch.

The plugin therefore resolves features for the **whole workspace** wherever
tasks share a cargo command, with one of three strategies, and runs a crate on
its own where they cannot:

| Strategy          | Used when                                                                  | How                                                                                         | Cost                                                                                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hakari`          | The workspace has a cargo-hakari configuration and passes the checks below | Build only the selected crates; the hack crate keeps third-party features unified           | The hack crate must be kept current, and a check of it runs in every run                                                                                                                                                       |
| `cargo`           | You opt in; experimental                                                   | Cargo's `resolver.feature-unification = "workspace"`, with `-Zfeature-unification`          | Needs a nightly toolchain until Cargo stabilises it; on stable its tasks fail; a lockfile change runs every crate again                                                                                                        |
| `workspace-build` | Fallback                                                                   | Build the whole workspace, then run only the test binaries you asked for, and every doctest | Compiles unaffected crates, and compiles and runs every library's doctests in each test run; a compile error in any crate fails every `test` task of the run; needs a warm build directory; a lockfile change runs every crate |

Under `workspace-build`, plain cargo shares the plugin's builds where it
builds the whole workspace too, as `cargo build --workspace` does; a plain
`cargo build -p api` resolves features for `api` alone and can compile again
what differs, as it would after a plain `cargo build --workspace`.

To choose a strategy yourself, set `featureUnification` in
`[workspace.metadata.nx]` of one workspace, or in the plugin options for all of
them ([Configuration](configuration.mara.md#all-settings)).

### Tests under `workspace-build`

Cargo cannot leave crates out of a test run without resolving features for the
rest. So under `workspace-build` a group's `test` tasks compile the tests of the
whole workspace, also where only one task is left to run, and then:

- run only the group's own **test binaries**, through a runner that the plugin
  passes to cargo for your host. Cargo hands every test executable to it, and
  it runs those of the group's crates and skips the others;
- run the **doctests of every crate** of the workspace with a plain
  `cargo test --doc`, and keep the results of the group's crates.

```sh
cargo test --workspace --no-run
cargo test --workspace --tests --no-fail-fast --message-format=json-render-diagnostics \
  --config 'target.x86_64-unknown-linux-gnu.runner=["/usr/bin/node", "…/test-runner.js"]'
cargo test --workspace --doc --no-fail-fast
```

The runner uses Nx's Node executable and leaves the Cargo configuration
and test environment unchanged. Each task requires a passing result for
every test binary of its crate. Test output and `CARGO_TERM_QUIET` cannot
hide missing results.

With nextest, the plugin uses a filter such as
`-E 'package(=api) | package(=core)'` instead of a runner. The profile chosen
by `NEXTEST_PROFILE` and its `default-filter` still apply. The task reports
how many tests nextest skipped.

What this costs:

- Every test run compiles and runs the doctests of every library in the
  workspace, also of crates you did not ask to test. A slow doctest elsewhere
  slows the run, one that hangs holds it up, and one with side effects, such as
  writing files, has them in every run. A failing doctest of another crate
  fails no task: each task warns and names the crate.
- A compile error in any crate's tests, examples or library stops the run, so
  every `test` task of the group fails, also for a crate you did not ask to
  test.
- A member that another member uses as a build-dependency is compiled a
  second time, with the profile for build scripts, the first time a test run
  follows a change or a plain `cargo test`, together with the member whose
  build script uses it.
- The runner starts once for each test binary of the workspace, one after
  another, which takes about 15 to 30 ms each.
- Where you configured a runner for your host, the plugin leaves it alone and
  runs each crate's tests in a cargo command of its own, which does not batch.
  It counts a runner as configured when `CARGO_TARGET_<TRIPLE>_RUNNER` is set
  for the host, or when a Cargo configuration file sets `runner` under
  `[target.<host triple>]` or any `[target.'cfg(…)']` table, also one that does
  not match your host. Each such task says so in its output.
- On macOS the runner has not been tested yet: a test that loads a dynamic
  library from the build folder may fail there, though never pass wrongly.

### When the hack crate is enough

cargo-hakari unifies the features of third-party crates only. The plugin
therefore uses `hakari` only where it can show that this is enough, whether
`hakari` is the default or you set it. When Nx creates the graph, it checks
each workspace with a cargo-hakari configuration, `.config/hakari.toml`:

| Check                        | Fails when                                                                                                                                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Members                      | A member asks another member for a feature, in any form: a `features` list, `default-features = false` on a member that declares a `default` feature, even `default = []`, or `other/feature` and `other?/feature` in its `[features]`; or a member's dev-dependency on itself asks for features |
| Hack crate dependency        | A member declares the hack crate only as an optional, target-specific, build or dev dependency. Even a default feature can be disabled with `--no-default-features`. Declare the hack crate as a required dependency in `[dependencies]`                                                         |
| Platforms                    | `platforms` in `.config/hakari.toml` does not list your host's triple. `cargo hakari init` leaves the list empty                                                                                                                                                                                 |
| Crates outside the workspace | A crate outside the workspace depends on a member through normal or build dependencies, a `[patch]`, `[replace]` or `paths` entry points at a member, or the plugin cannot see the dependencies of a path crate outside                                                                          |
| Configuration                | `.config/hakari.toml` has a non-empty `traversal-excludes`, `final-excludes` or `registries`, `workspace-hack-line-style = "version-only"`, or another setting that the plugin does not know to leave nothing to the selection                                                                   |

If one fails, the whole workspace uses `workspace-build`, and the plugin says
why: a warning that names the check and the first crate or setting that
failed it, printed when the graph is created and at the start of every task of
the workspace. If that is how your workspace is meant to build, set
`featureUnification = "workspace-build"` in its `[workspace.metadata.nx]`: the
plugin then checks nothing and the warning goes away.

With `hakari`, the plugin also covers what the checks cannot see in advance:

- **A stale hack crate.** Every run that includes a cached task of the
  workspace's crates first runs the workspace's `hakari-check` task, which runs
  `cargo hakari generate --diff` and `cargo hakari manage-deps --dry-run`. If
  the hack crate is stale, it fails with cargo-hakari's output and no task of
  the workspace's crates runs. Run `cargo hakari generate` and
  `cargo hakari manage-deps`, and commit the result. The check is not cached.
  It reads the whole package graph, so on a machine whose Cargo home is empty
  it downloads every package of the lockfile, also those for other platforms,
  and offline it needs them there already, as `cargo fetch` leaves them.
- **Another triple.** Tasks that build for a triple that `platforms` does not
  list run one crate per cargo command. Where the triple is set in the
  repository, such as by `build.target` or a `targetTriple` in a crate's
  table, the plugin also warns and names it; one you pass with
  `--targetTriple` gets no warning.
- **Feature flags.** The all-features configuration, `noDefaultFeatures` and
  `features` run one crate per cargo command, because cargo applies them to
  the crates that a command selects. Only the default features batch.
- **Missing features.** The hack crate can enable a feature a member forgot
  to declare. The plugin does not check each crate in isolation.

The hack crate is never published, and publishing a crate that depends on an
unpublished hack crate stops early with guidance
([Releasing](release.mara.md#dependencies-that-are-not-published)).

Under `hakari` a crate's key holds the hack crate's manifest and
`.config/hakari.toml` in place of the other members' manifests. Under
`workspace-build` and `cargo`, which build with the features of the whole
workspace, it holds what any member can change: every member's manifest, the
locked packages of every member, and the path crates outside the workspace
that any member uses. A change to `Cargo.lock` that moves any member's
packages, or to such a crate, then runs every crate of the workspace again
([Caching](caching.mara.md#lockfile-changes)). The key does not hold the
other members' sources: a compile error in another member fails the `test`
tasks that run in the same cargo command, but a crate's cached result, which
says that its own tests passed, is still restored. With
`NX_CACHE_FAILURES=true`, such a failure is stored under a key that does not
hold its cause ([What is stored](caching.mara.md#what-is-stored)).

## Feature sets and target triples

- Feature sets are Nx configurations at workspace level: the default features
  and all features.

  ```sh
  nx run-many -t test                     # default features
  nx run-many -t test -c all-features
  ```

- A crate that needs something else names it as `crate/feature`, or forms its
  own group.
- Under `hakari`, every feature set but the default features runs one crate
  per cargo command: these configurations do not batch. Under
  `workspace-build`, the whole workspace builds with the flags, which then act
  on every member, so they batch on the host.
- A platform triple for the same kind of artifact is a flag. A different kind
  of artifact, such as wasm or a Node addon, gets its own target
  ([napi and wasm artifacts](artifacts.mara.md)). Under `workspace-build`, a
  non-host triple runs one crate per cargo command, because the whole
  workspace may not build for it.
- v1 runs tests on the host triple only.

## Requirements

---

<a id="01M78FHG7FRS15ZD38BR42JSK7"></a>

### Run a group of tasks with one cargo command per step

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-BATCHING                                                     |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

By default, tasks with equivalent commands and environments share one Cargo call
per step. Run tasks separately when a batch could leave an unchecked cache
key after execution. Cache hits skip execution. Each task keeps its own output, result,
artifacts, and cache entry. A failed test affects only its crate. A compile error
fails dependent tasks and every test task it prevents from running. When Cargo
denies warnings, a reported warning fails the entire step if Cargo cannot
attribute the failure.

Before the plugin expands a task's dotenv files in a batch, it checks the
same definitions it will expand against the command's environment. A
reference to a variable that depends on how Nx runs the task fails that
task before Cargo runs. The same check applies to single tasks and coverage
collection. Nx itself expands files before it starts a single executor.

---

<a id="01M78FHG7FNYQZJD8HRKA23YRY"></a>

### Make a crate's result independent of its batch

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-STABLE-FEATURES                                              |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Changing the other tasks in a batch must leave a crate's feature selection and
result unchanged. Shared commands compile dependencies with consistent features.
When the plugin cannot guarantee that, it runs each crate separately with its own
features.
