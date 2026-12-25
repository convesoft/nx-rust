# Caching

Nx caches task results and final artifacts. Cargo manages intermediate files.
A cache hit restores only the [outputs of the target](#what-is-stored).

## What is in a cache key

| Input                        | Details                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Crate files                  | The crate folder, except for generated napi and wasm outputs and the workspace lockfile                                           |
| Workspace files              | Root `Cargo.toml`, plus `rust-toolchain.toml`, `.cargo/config.toml`, and `.cargo/config` between the crate and repository root    |
| Dependency sources           | The same inputs for normal, build, and dev dependencies, including path crates without an Nx project                              |
| Declared files               | [`fileInputs`](#files-outside-the-crate) in crate and workspace manifests, including those of dependencies                        |
| External dependencies        | The [locked packages](#lockfile-changes) the crate reaches, or those of all members with `cargo` or `workspace-build`             |
| Member manifests             | With `hakari`, the hack crate's `Cargo.toml` and `.config/hakari.toml`. Otherwise, every member's `Cargo.toml` that Nx sees       |
| Crates outside the workspace | With `cargo` or `workspace-build`, all members' external path crates, including their declared file, variable, and command inputs |
| Plugin                       | Versions of the graph plugin and executor, plus npm dependencies when Nx analyzes the root package                                |
| Node addons                  | For `napi-build`, the versions of `@napi-rs/cli` and its dependencies installed for the crate                                     |
| Tool configuration           | Clippy configuration for `lint`, rustfmt configuration for `fmt-check`, and `.config/nextest.toml` for nextest                    |
| Environment                  | The [variables for this target](#environment-variables) and any extra variables and commands you declare                          |
| Toolchain                    | [Compiler identity](#where-cargo-runs) and, for `doc` and `test`, rustdoc identity                                                |
| Artifact folders             | For `build` and `doc`, the resolved artifact directory and target triples, including task environment and external Cargo settings |
| Test mode                    | With `affectedTests`, [mode](testing.mara.md#affected-tests) and, in affected mode, the baseline commit                           |
| Options                      | Features, profile, and target triple                                                                                              |

Nx also hashes `nx.json` and the project configuration of each crate and its
dependencies. A change to `nx.json` invalidates all tasks. A changed target
option invalidates all tasks of that crate and its dependents, even when
the option comes from `project.json` or `targetDefaults`.

The plugin includes entries from the `default` named input outside
`{projectRoot}`, such as `sharedGlobals`. It includes the crate's whole folder
regardless of your `default`.

With `workspace-build` or `cargo`, even a member excluded from Nx can change
the features Cargo enables for other members. Nx hashes local dependencies
outside the Cargo workspace for every member's `build`, `check`, `lint`, `test`,
`napi-build`, and `wasm-build`, and for the workspace's `doc`. This includes
local overrides through `[patch]`, `[replace]`, and `paths`. A sibling's
dependencies alone do not affect `fmt-check`.

Excluding a member in the plugin entry keeps its manifest visible to Nx.
If you ignore the manifest in `.gitignore` or `.nxignore`, changing a feature
it requests can leave Nx restoring an old sibling executable, even when Nx
sees the dependency. If another crate depends on the ignored member, edits
to the member's source files can also leave that crate's results stale.

Remove the ignore rule for the whole member folder or declare a workspace
command that covers the manifest and every source input. For a member with
only `Cargo.toml` and `src/lib.rs`, use the following command.

```toml
[workspace.metadata.nx]
runtimeInputs = ["cksum rust/crates/lib/Cargo.toml rust/crates/lib/src/lib.rs"]
```

Hashing only `Cargo.toml` covers feature edits but misses source edits.
The warning remains because nx-rust cannot tell which files a command reads.

Cargo can build a path dependency even if its own workspace has a missing
or invalid member manifest or two packages with the same name. If only
ignored or excluded members reach that dependency, nx-rust warns when
Cargo cannot report its metadata. Without that report, nx-rust cannot
follow the dependency's own paths. The targets listed above run uncached,
including `doc`. If you use `hakari`, the missing report triggers the
fallback to `workspace-build`. Repair the dependency's
workspace and rerun the metadata command in the warning. Until then, use
`nx run-many` because `nx affected` can miss changes behind the dependency.

If a project reaches the broken dependency by path, graph creation fails.
This includes paths from a local replacement that the project can use,
such as a crate in `[patch]`. If Cargo cannot report the replacement itself,
a direct path from an ignored or excluded member still disables caching
as described above.

If Nx cannot see a dependency, move it into the repository or remove the
ignore rule. If neither works, set `runtimeInputs` for the whole workspace.
A command on one consumer misses unrelated members. This example covers a
fork with two files, relative to the repository root.

```toml
[workspace.metadata.nx]
runtimeInputs = ["cksum vendor/fork/Cargo.toml vendor/fork/src/lib.rs"]
```

This command affects every cached member target, including `fmt-check`.
The workspace's `doc` target inherits it through the member projects.
If there are no member projects, set the command directly on `doc` instead.

```toml
[workspace.metadata.nx.project.targets.doc]
inputs = ["...", { runtime = "cksum vendor/fork/Cargo.toml vendor/fork/src/lib.rs" }]
```

Run `nx run-many` after a change that `nx affected` cannot see.

Most [project warnings](setup.mara.md#error-messages-and-warnings) affect
the keys of the crate and its dependents. When hashing a warning, the plugin
uses relative paths inside the repository, so the checkout location makes
no difference to the warning's hash. If Cargo's artifact directory lies
outside the repository, the plugin hashes its absolute path in the warning.
Switching between two such directories changes even the `fmt-check` key.

Warnings about [unhashed Cargo settings](#cargo-configuration-that-nx-does-not-hash),
[unhashed Clippy configuration](#unhashed-clippy-configuration),
and [unhashed rustfmt settings](#unhashed-rustfmt-configuration)
stay out of the key. For example, a `fmt-check` cache hit can replay a
warning about `~/.rustfmt.toml` after you remove it, or omit the warning
if you added the file after the cached run.

Local replacements through `[patch]`, `[replace]`, and `paths` count as
[dependencies](workspaces.mara.md#the-dependency-graph), including their own
path dependencies.

The crate folder includes README files, templates, and migrations that a
build script or macro can read. A [negated pattern](configuration.mara.md#changing-an-inferred-target)
in a target's `inputs` excludes matching files. Exclude only files the target
never reads. Otherwise Nx can restore a result built with old content.

### Environment variables

Nx hashes these variables by default.

- Rust tools and flags include `RUSTFLAGS`, `CARGO_ENCODED_RUSTFLAGS`,
  `RUSTDOCFLAGS`, `CARGO_ENCODED_RUSTDOCFLAGS`, `RUSTC`, `RUSTC_WRAPPER`,
  `RUSTC_WORKSPACE_WRAPPER`, `RUSTDOC`, and `RUSTC_BOOTSTRAP`.
- Cargo settings include `CARGO_BUILD_TARGET`, `CARGO_BUILD_RUSTFLAGS`,
  `CARGO_BUILD_RUSTDOCFLAGS`, `CARGO_BUILD_RUSTC`, `CARGO_BUILD_RUSTC_WRAPPER`,
  `CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER`, `CARGO_BUILD_RUSTDOC`, and all
  `CARGO_PROFILE_*` and `CARGO_TARGET_*` variables except `CARGO_TARGET_DIR`.
  `build` and `doc` hash the resolved artifact directory separately.
- Native builds include `CC`, `CXX`, `AR`, `CFLAGS`, `CXXFLAGS`, `PKG_CONFIG_PATH`,
  `MACOSX_DEPLOYMENT_TARGET`, `OPENSSL_DIR`, `OPENSSL_LIB_DIR`,
  `OPENSSL_INCLUDE_DIR`, `OPENSSL_STATIC`, and `OPENSSL_NO_VENDOR`.
- Compiling targets include `CARGO_BUILD_WARNINGS`. `lint` also includes
  `CLIPPY_CONF_DIR`. With `CLIPPY_CONF_DIR`, Clippy searches that directory
  and its ancestors for `.clippy.toml` or `clippy.toml`. The key includes the
  configuration it finds, even when Cargo's `[env]` sets the directory.
- Tests with nextest include all `NEXTEST_*` variables. A coverage baseline
  ignores [those that only schedule a run](ci.mara.md#the-coverage-baseline).

If a build script or test depends on another variable or an external tool,
add the variable or a command whose output identifies the tool.

```toml
# rust/Cargo.toml
[workspace.metadata.nx]
envInputs = ["PROTOC", "DATABASE_URL"]
runtimeInputs = ["protoc --version"]
```

`envInputs` and `runtimeInputs` work in the plugin options for every crate, in
`[workspace.metadata.nx]` for the members of a workspace and in
`[package.metadata.nx]` for one crate. The three add up. What they add joins
the crate's `default` named input, so it counts for every cached target of the
crate, and it also reaches the keys of the crates that depend on it, because
they compile it too. That holds for a path dependency without an Nx project
and for a crate whose edge the graph leaves out, as long as Cargo reports the
crate.

A variable or program that only the tests read, such as a test database's
address or a tool that a test starts from `PATH`, needs none of that reach.
Add it to the `inputs` of the crate's `test` target instead, after `"..."`,
and only that target's key holds it
([Configuration](configuration.mara.md#changing-an-inferred-target)):

```toml
# rust/crates/api/Cargo.toml
[package.metadata.nx.targets.test]
inputs = ["...", { env = "TEST_DATABASE_URL" }, { runtime = "tar --version" }]
```

A new `TEST_DATABASE_URL`, or a `tar` of another version earlier on `PATH`,
then runs `api:test` again, while `api:build` and the crates that depend on
`api` are restored from the cache.

`nx affected` selects tasks by changed files. Environment changes and tool
updates can invalidate cache entries without selecting a task. After such a
change, use `nx run-many` to check every project's key. To make toolchain
changes visible to `nx affected`, pin the version in `rust-toolchain.toml`.

If a task reports `a runtime input did not finish`, check that `sh` can run
and write to `.nx/workspace-data`. The plugin checks for a completion record
from each of its runtime inputs before it allows a cacheable task to run.
Use `--skip-nx-cache` to run the task without reading or writing the cache.
The plugin also [separates dependent tasks](execution.mara.md#batching-and-features)
when Nx could recompute the key after the batch finishes.

## Files outside the crate

A build script can name files outside its crate's folder with
`cargo::rerun-if-changed`, and a macro such as `include_str!` can pull them in,
for example protocol definitions that several crates share. The plugin does
not guess these paths: list them under `fileInputs`, as glob patterns relative
to the `Cargo.toml` that holds them.

```toml
# rust/crates/api/Cargo.toml
[package.metadata.nx]
fileInputs = ["../../../proto/**/*.proto", "../../../README.md"]
```

- The files count for every cached target of the crate and of every crate that
  depends on it, from the first run on, and `nx affected` sees a change to
  them.
- In `[workspace.metadata.nx]` the patterns apply to every member. A crate has
  its workspace's patterns and its own.
- A pattern can name files of other crates and Nx projects, such as
  `../*/src/**` for the sources of the crates beside this one. Nx counts what a
  pattern names only for the project whose folder holds the place where the
  pattern starts, so nx-rust adds a pattern for the folder of each project it
  creates below that place. A project of another plugin there, such as one
  that a `project.json` creates, stops graph creation with the pattern to add
  for its folder. Each alternative of braces counts as a pattern of its own,
  and a pattern that ends in `/`, or whose last part is a name such as
  `../*/templates`, counts everything below the folders it names.
- Files that Git ignores can be listed too, and are hashed. `nx affected` does
  not see a change to a file that the root `.gitignore` or `.nxignore` ignores,
  though; `nx run-many` still runs the tasks again, because their keys change.
- A symbolic link in a pattern before its first wildcard counts as the file or
  folder it points to. A wildcard does not follow links: `**` skips a linked
  folder, and Nx keeps the first hash of a linked file that `*` matches, so
  list the linked folder or file itself.
- A pattern that leaves the repository, also through a symbolic link, or
  points into Cargo's build or artifact directory, stops graph creation, and
  so does a `..` after a wildcard. Nx does not track files outside the
  repository; cover those with a command under `runtimeInputs`. A pattern
  whose folder holds Cargo's build or artifact directory, such as
  `../../**`, leaves that directory out, so that a build changes no key.

Keep fixtures outside Cargo's build and artifact directories. If tests must
read a file inside `target/`, hash it with a runtime input. This works only if
the file exists before Nx computes the key.

```toml
# rust/crates/api/Cargo.toml
[package.metadata.nx.targets.test]
inputs = ["...", { runtime = "cksum rust/target/debug/golden.txt" }]
```

The command runs in the repository root, and Nx keys what it prints on
standard output and standard error, whatever its exit status. A changed, empty
or missing file thus each gives another key, the missing one through cksum's
message, and the same content gives the same key again.

Where the step that writes the files runs after Nx has computed the key, key
every input of that step instead: its own input files, its options and the
version of the tool. The tool's version alone is enough only where nothing
else decides what it writes. A path relative to `CARGO_BIN_EXE_<name>` lies in
the artifact directory that `CARGO_TARGET_DIR` or `build.target-dir` sets, so
it moves with them, and the command has to name the same place; a path
relative to `env!("CARGO_MANIFEST_DIR")` does not move.

Whenever `build` runs cargo, also when nothing needs compiling, the plugin
reads the dependency files that Cargo writes beside the crate's library and
binaries, such as `target/debug/libapi.d` and `target/debug/api.d`. If one
names a file in the repository that none of the task's inputs covers, the task
fails, lists the files and shows the `fileInputs` line to add. Where Cargo's
configuration or `CARGO_BUILD_TARGET` picks the target triple, it reads them
in that triple's folder. A record that the plugin cannot attribute with
certainty, for example for a triple whose folder it cannot name, such as
`host-tuple`, is not read. With
`build.dep-info-basedir` set, Cargo records a path that runs through a symbolic
link and then `..` as the file that its text names, so the check can name a
file that was not read; the `fileInputs` line it shows still lets the build
pass. The other crates built in the same cargo call keep their results. A failed task is never cached as a success;
with `NX_CACHE_FAILURES=true`, Nx replays the failure until its key changes,
which adding the line does.

Other targets are not checked this way, because Cargo keeps their records only
inside its build directory. A file that only tests read is yours to list. So is
a file that a proc macro opens by itself: Cargo does not track it either, and
plain `cargo` will not rebuild when it changes.

## Lockfile changes

A crate's key does not hold the whole `Cargo.lock`, only the packages the crate
reaches in it. Each workspace has a `lockfile` task that runs in every Nx run
that includes one of its crates' cached tasks. It runs
`cargo update --workspace`, which leaves an up-to-date lockfile alone and
updates an outdated one exactly as your next `cargo build` would. It then
writes one digest per crate into `.nx/workspace-data/nx-rust/lockfile`. Every
cached task of a crate except `fmt-check` waits for it and reads the crate's
digest. A digest covers the version, source and checksum of each package the
crate depends on, directly or through other crates, for every platform and
feature set, and which version of a package each of them uses.

```text
rust/Cargo.lock: ryu 1.0.23 -> 1.0.24, which only "api" reaches

nx affected -t test
  rust:lockfile   runs and writes new digests
  api:test        runs: its digest changed
  core:test       restored from the cache: its digest is the same
```

That holds under the `hakari` feature strategy. Under `workspace-build` and
`cargo`, which build every crate with the features of the whole workspace, a
package that only one member reaches can switch on a feature of a dependency
that the others share, so every crate's key holds the digests of all members
([Batching and features](execution.mara.md#feature-unification)). There a
change to `Cargo.lock` that changes any member's digest runs every crate of
the workspace again; in the example, `core:test` runs as well. That costs
time, never a stale result.

After a change to `Cargo.lock` or to a manifest, `nx affected` selects the
cached tasks of every crate of that workspace, because Nx cannot tell which
ones the change reaches. The keys can: the crates whose keys stayed the same
are restored from the cache, so they cost a lookup, not a build.

- Add a dependency and run `nx build` as you would run `cargo build`: the
  `lockfile` task lets cargo add it to `Cargo.lock` first, and the crates are
  keyed on the result. A missing `Cargo.lock` is created the same way.
- In locked mode the `lockfile` task fails on an outdated or missing
  `Cargo.lock` with cargo's message, and no task of that workspace's crates
  runs.
- The `lockfile` task costs one cargo call per workspace in every run, also
  when everything else is restored from the cache. On a machine whose Cargo
  home is empty, that call fetches the registry index entries the build would
  fetch anyway.
- Features are not part of the digest. `Cargo.lock` does not record them; the
  features a crate asks for are in its `Cargo.toml` and its target options,
  which are inputs anyway.
- A `Cargo.lock` that git ignores is read all the same.
- With `--exclude-task-dependencies` the `lockfile` task does not run. The
  crates' cached tasks then run and store nothing that a later run restores.
- A cached crate task that runs without the `lockfile` task in a run that does
  not exclude task dependencies, for example because a `project.json` replaces
  its `dependsOn`, fails before cargo runs: its key would hold no digest. Keep
  the dependency with `"..."`, as in `"dependsOn": ["...", "^codegen"]`.
- A cached task fails when `Cargo.lock` changes while it runs, for example
  because you edited a manifest during the run, or because another `nx`
  command that ran at the same time updated the lockfile, so that its key no
  longer describes what cargo built. Under `workspace-build` and `cargo`, that
  includes a change to packages that only another crate of the workspace
  reaches, because the key holds every crate's digest. Nx stores no result for it, unless you set
  `NX_CACHE_FAILURES=true` ([What is stored](#what-is-stored)); run it again.
- A workspace whose root `Cargo.toml` Nx hands to no entry of the plugin, for
  example because an `exclude` of the plugin's entry in `nx.json` names it,
  has no `lockfile` task. Its crates' `build`, `check`, `lint` and `test` then
  run uncached, and graph creation warns.
- If a script or target replaces the executor of the workspace's `lockfile`
  or, under Hakari, `hakari-check`, Nx stops while building the project graph.
  Rename the script or target, or give the plugin's check an unused name
  with [`targetNames`](configuration.mara.md#target-names) in `nx.json`.

Rust tasks hash nx-rust and its dependencies when Nx analyzes the JS lockfile
and finds the plugin there. `napi-build` also hashes `@napi-rs/cli` and its
dependencies when Nx finds that package. Even without a lockfile, `napi-build`
checks the installed versions that the crate uses to generate the types and
JS loader. This includes optional and peer dependencies, so a change can
trigger a rebuild even if the generated files stay the same. Without an Nx
package node, edits to installed code that preserve versions and dependency
relationships leave the key unchanged. If a dependency manifest cannot be
read or lacks a version, the runtime check prevents cache reuse.

For tasks that name these npm packages, `projectsAffectedByDependencyUpdates`
in the `@nx/js` section of `pluginsConfig` in `nx.json` controls selection.
Nx's default, `all`, selects those tasks after any JS lockfile change and
restores unchanged results from the cache. With `auto`, Nx selects them when
the change reaches a named package or one of its dependencies. A JS lockfile
change alone skips Rust tasks that name no npm package.

A Cargo workspace or crate at the repository root is the exception, because it
shares its folder with your JS package. Nx counts the JS lockfile as
configuration of the project there, so any change to it selects that project's
tasks and the tasks of its crates. The folder is also an input, `package.json`
and the JS lockfile with it, and Nx links the project to the npm packages that
`package.json` lists. A change to either file therefore changes the keys of
`doc` on a workspace project there, of every cached target of a crate at the
root and of every crate that depends on that crate, directly or through other
crates: those tasks run, and so does the uncached `lockfile` task. The tasks of
the other crates are restored from the cache. A Cargo workspace in a
subfolder, such as `rust/`, avoids both.

## Where cargo runs

The plugin starts every cargo command in the root folder of the crate's
workspace. rustup and Cargo choose `rust-toolchain.toml` and
`.cargo/config.toml` by the folder a command starts in, so the files that count
are those at the workspace root and above it.

- A toolchain or configuration file **inside a member crate** applies only to a
  `cargo` you start in that crate's folder. It does not apply to Nx runs,
  although a change to it still changes the cache key.
- Every command but `cargo fmt` selects the crate by its full package ID
  specification, as `cargo pkgid` prints it, such as
  `-p path+file:///home/me/repo/rust/crates/api#0.1.0`, so that a dependency
  with the crate's name, such as an older version of the crate itself, makes
  no command ambiguous. Each task asks cargo for it before its command. The
  path in it reaches no cache key.
- The toolchain in the key is whatever `rustc -Vv` reports in the workspace
  root. `RUSTUP_TOOLCHAIN`, `rustup override` and a toolchain installed without
  rustup are all respected. Nx runs `rustc -Vv` with each task's environment, so
  a `RUSTUP_TOOLCHAIN` in a crate's `.env` gives that crate's tasks another
  toolchain, in their keys and when they run. Plain `cargo` does not read
  `.env` files. If that toolchain is not installed, computing the
  key does not install it: the task gets a key that matches no stored result
  and runs, and its cargo installs the toolchain as plain `cargo` would.
- Where `RUSTC`, `CARGO_BUILD_RUSTC` or `build.rustc` names the compiler that
  cargo runs, the key also holds that compiler's `-Vv`, and for `doc` and
  `test` that of a rustdoc that `RUSTDOC`, `CARGO_BUILD_RUSTDOC` or
  `build.rustdoc` names. The key follows the program at that path, also when
  it is replaced while the path stays the same, as `rustup update` does for a
  channel's path. A compiler that does not exist, or an empty `RUSTC`, gives
  a key that matches no stored result, and cargo fails as it would without
  Nx.
- The plugin reads `build.rustc` and `build.rustdoc` when Nx creates the
  graph. The Nx daemon does not watch configuration files outside the repository, such
  as `~/.cargo/config.toml`: after you change the compiler there, run
  `nx reset` or stop the daemon with `nx daemon --stop`. Set `CARGO_HOME` in
  the shell or the repository's root `.env`, not in a `.env` that Nx loads
  only for a task.
- A wrapper that `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER` or
  `build.rustc-wrapper` names counts by its name only. If it runs another
  compiler than the one cargo hands it, add a command that prints that
  compiler's version to `runtimeInputs`.
- Cargo may create or update `Cargo.lock` during a task, as it does for plain
  `cargo`. With the `locked` option, or `NX_RUST_LOCKED=true` for one run,
  every cargo command of a task passes `--locked` and fails instead. Three
  targets never pass it: `update`, which exists to change the lockfile, and
  `fmt` and `fmt-check`, because `cargo fmt` reads no lockfile and rejects the
  flag. `audit` runs cargo-audit, which only reads `Cargo.lock` and has no such
  flag. Building the project graph never touches `Cargo.lock`.
- In locked mode, every run in which the `lockfile` task runs fails on an
  outdated `Cargo.lock`, also when every crate task is then restored from the
  cache. A run of `fmt` or `fmt-check` alone, one with
  `--exclude-task-dependencies` and one without Rust tasks do not check it; for
  that, see
  [Continuous integration](ci.mara.md#cache-two-things-in-two-places).

### Seeing the command

Run Nx with `--verbose`, or with `NX_VERBOSE_LOGGING=true` in the shell or the
repository's root `.env`, to see the cargo command of each task. Right before cargo starts, the task prints where cargo
runs and the command, as lines that you can paste into a shell:

```text
good:test: @convesoft/nx-rust runs cargo as these lines do in a POSIX shell:
  cd /home/me/repo/rust
  cargo test -p 'path+file:///home/me/repo/rust/crates/good#0.1.0'
```

```sh
nx test good --verbose
nx affected -t test --verbose --skip-nx-cache   # tasks with a cached result too
```

- Without the flag, nothing of this is printed. Cargo's own hints, such as
  ``to rerun pass `-p good --lib` ``, use the package name, which is ambiguous
  where a dependency has the crate's name; the printed line is not.
- cargo runs with the environment that Nx gives the task: the shell's, with
  the `.env` files that Nx loads for the task, such as one in the crate's
  folder. The lines name only the variables that the plugin sets itself, none
  at present, so set a variable that only such a file gives by hand.
- A task that Nx restores from the cache runs no cargo and prints what it
  printed when its result was stored. A verbose run stores the lines with the
  result, so a later hit, also without the flag and on another machine that
  shares the cache, shows them with that run's folder, as cargo's own
  `Compiling` lines show it. `--skip-nx-cache` runs the task, shows its
  command and stores nothing.
- `--verbose` changes no cache key.
- The line of a nextest run leaves out a `--tool-config-file` that exists only
  while the task runs and tells nextest where to write its
  [JUnit report](testing.mara.md#junit-reports).
- The `lockfile` task prints its own `cargo update --workspace`. The lookups
  that a task makes first, such as the `cargo metadata` call that gives the
  package ID specification, are not printed.

### Cargo configuration that Nx does not hash

By default Nx skips Cargo configuration files above the repository, in your
Cargo home, or hidden by `.gitignore` or `.nxignore`. If such a file sets
something that can change a build or a check
(`[build]`, `[target]`, `[host]`, `[profile]`, `[env]`, `[patch]`,
`[source]`, `paths`, `[unstable]` or `[doc]`), each task in the affected
workspaces names the file in a warning when it runs. A file with only other
settings, such as `[alias]`, `[net]` or `[registries]`, draws none.

The plugin leaves this warning out of the key so users with different
Cargo homes can share cached results. On a hit, Nx replays the
[stored task output](setup.mara.md#error-messages-and-warnings).

- Changing `build.rustflags` in `~/.cargo/config.toml` can leave the key
  unchanged, so Nx can restore an earlier result. A `[patch]` that adds a
  dependency can still change the key through that dependency. After
  changing the file, run `nx reset`, which empties the local cache.
- `--skip-nx-cache` makes one command run its tasks, but Nx stores none of
  their results, so a later run without it can still restore a result from
  before the change.
- Stop ignoring a file inside the repository, and Nx hashes it like the other
  configuration files.
- Where the file redirects dependencies through `[patch]` or `paths`, the Nx
  daemon also keeps the graph's edges, and whether a workspace can use the
  `hakari` feature strategy, until it creates the graph again; `nx reset`
  restarts it. Redirections in the root `Cargo.toml` or in a
  `.cargo/config.toml` that Nx reads are followed at once.

### Linked configuration

A Cargo configuration file that Nx sees, a file that it includes, a
`rust-toolchain.toml` or a manifest of the workspace can be a symbolic link,
for example to settings that several repositories share. Each cached task of
the workspace reads through such a link on every cache lookup, so an edit to
the file behind it runs the task again. This also covers a file that Nx
ignores or that lies outside the repository, but `nx affected` cannot see an
edit there, so run the tasks directly with `nx run-many`. With the daemon, the
project graph is then older than the file: the tasks run without the cache and
warn until you run `nx reset` or change a file that Nx sees.

If Nx ignores the link itself, or `.cargo` is a linked folder, the
[warning about unhashed configuration](#cargo-configuration-that-nx-does-not-hash)
applies.

### Unhashed Clippy configuration

Unless you set `CLIPPY_CONF_DIR` in the environment or Cargo's `[env]`,
Clippy searches from the crate's folder up to the file system's root.
It stops at the first folder with `.clippy.toml` or `clippy.toml` and uses
`.clippy.toml` if both exist.

Graph creation warns once per selected file above the repository or
ignored by Nx. The crate's `lint` task repeats the warning. So do consumers
in the same Cargo workspace, even if they have their own Clippy settings.
For example, suppose `client` depends on `mid`, which depends on `model`.
If `client` and `model` share a workspace, `client:lint` warns about an
ignored `model/.clippy.toml` even when `mid` belongs to another workspace.
Changing that file can leave a passing `client:lint` result in the cache.
A hit [replays the original task output](setup.mara.md#error-messages-and-warnings).
Run `nx run client:lint --skip-nx-cache` to check the current result.

The warning follows normal path dependencies and those of build scripts.
With the default `allTargets = true`, it also covers the linted crate's
dev dependencies and their normal and build dependencies. The warning
stops there even when Cargo checks the whole workspace.
Graph creation sees declared dependencies, so a warning can cover an
optional dependency that this run leaves out.

Remove the ignore rule or set [`CLIPPY_CONF_DIR`](#environment-variables)
so the key includes the settings. To override a file above the repository,
put a visible `clippy.toml` in the repository root. Otherwise, run `nx reset`
after each change.

The warning uses the environment at graph creation. If only a task's
dotenv file sets `CLIPPY_CONF_DIR`, the warning can name a different file.
The `lint` key still includes the configuration the task selects.

When Nx sees a selected Clippy symlink in the crate's inputs, `lint`
reads through the link on each cache lookup. This covers edits to ignored
and external targets too. Run `lint` directly for those edits because
`nx affected` cannot see them. If Nx ignores the link but its visible
target lies in the crate or a dependency, the plugin declares the target
and reads through the link too. Otherwise the ignored link triggers a
warning. After redirecting an ignored link, run `lint` directly and
refresh the graph with `nx reset` so affected selection sees the new path.

### Unhashed rustfmt configuration

rustfmt searches from each source file's folder up to the file system's
root. It prefers `.rustfmt.toml` to `rustfmt.toml` in the same folder.
If it finds neither, it checks your home folder, then
`$XDG_CONFIG_HOME/rustfmt/` (by default `~/.config/rustfmt/`). On macOS,
it checks `~/Library/Application Support/rustfmt/` after your home folder.

Graph creation, `fmt-check` and `fmt` warn if Nx ignores the selected file,
even when it sits beside a source file. They also warn about files above
the repository and user files outside the crate's inputs. For example, if
`HOME` points into a nested crate, Nx can hash `~/.rustfmt.toml` for that
crate and omit it for the outer crate. The outer crate gets the warning.

Like `lint`, `fmt-check` reads through selected symlinks in the crate's
inputs on each cache lookup. If a user file links to a visible file in a
crate, the plugin tracks the link and target for that crate and its
dependents and skips the warning for them.

Changing an unhashed file can leave a stale `fmt-check` result in the cache.
A hit can [replay an outdated warning](setup.mara.md#error-messages-and-warnings).
Remove the ignore rule or put a visible `rustfmt.toml` in the crate's folder.
A nearer file still takes precedence. Otherwise, run `nx reset` after each
change. `--skip-nx-cache` bypasses the cache for one command.

## What is stored

| Target                                                                 | Cached | Stored                                                                                |
| ---------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------- |
| `check`, `lint`, `fmt-check`                                           | Yes    | Nothing but the result and the terminal output                                        |
| `test`                                                                 | Yes    | The same and, with nextest, the crate's [JUnit report](testing.mara.md#junit-reports) |
| `build`                                                                | Yes    | Final artifacts only: executables, `cdylib` and `staticlib` files                     |
| `doc`, on the workspace project                                        | Yes    | The workspace's whole doc folder                                                      |
| `lockfile`, on the workspace project                                   | No     | Nothing; its digests stay in `.nx/workspace-data`                                     |
| `hakari-check`, on the workspace project                               | No     | Nothing                                                                               |
| `fmt`, `bench`, `run`, `audit`, `deny`, `update`, `nx-release-publish` | No     | Nothing                                                                               |

A cache hit on `test` means "these tests passed for exactly these inputs", and
at most its report is copied. A cache hit on `build` restores the declared final files.
For `wasm32-unknown-unknown`, a `cdylib` named `core_lib` produces
`core_lib.wasm`. A binary named `my-cli` keeps its hyphen, so a cache hit
restores `my-cli.wasm`. Nx leaves Cargo's dependency records (`.d` files),
`rlib` files and other intermediate files untouched.

`cargo test` writes binaries too: for a crate with a binary and an integration
test, it builds the binary with the dev-dependencies' features and puts it
where `cargo build` put its own. In such crates `test` waits for `build`, so
that Nx always stores the binary of `cargo build`
([Targets](targets.mara.md#tests-that-build-a-crates-binaries)). With
batching on, as by default, the `test` batch puts back the binaries that the
command's cached builds stored when it ends, so that after
`nx run-many -t build test` the artifact directory holds the binary of
`cargo build`, and a task that depends on `build` and runs after the tests
reads it. While the tests run, the binary there is that of `cargo test`.
With `--batch=false`, the artifact directory keeps the binary of
`cargo test`, as plain `cargo build && cargo test` leaves it, until the next
`build`, run or restored, puts its own back.

Cargo names a binary's file after the binary and a library's file after the
library, not after the crate. Where two crates that share an artifact
directory, in one workspace or in workspaces with the same `build.target-dir`,
have binaries, or `cdylib` or `staticlib` libraries, of one name, cargo keeps
a single file, that of the crate it built last, and warns of an
`output filename collision` when one command builds both. The same goes for
workspaces whose artifact directory lies inside another's, such as
`target/x86_64-unknown-linux-gnu` beside `target`, since a build for that
triple in the one writes the other's folder, and for workspaces that separate
entries of the plugin in `nx.json` receive. So that no cache
entry holds the other crate's file, the plugin runs the `build` of those
crates uncached, and their `test` too where integration tests run the binary,
and says so when Nx creates the graph and at the start of those crates'
tasks. Names that differ only in case count as one, because macOS takes them
for one file. Their other targets stay cached.

The plugin recognizes aliases that resolve directly to separate installed
copies of nx-rust. A wrapper that loads another copy can hide its projects
during graph creation. If it does, a cached build or test that
would share such a file then fails when it starts, naming the other project.

On wasm, a binary and a `cdylib` named `cli` both write `cli.wasm` and
`cli.d`. If they belong to different crates that share an artifact directory,
the plugin leaves both `build` targets uncached, even for native builds.
The plugin sets the cache policy when it creates the graph, before Nx applies
a command-line target triple. The separate `wasm-build` target compiles the
library in its own staging directory, so this collision does not affect it.

`cargo doc` refuses a workspace whose binaries share a name, and so does its
`doc` target, until one binary is renamed or gets `doc = false`. Rename one
of the binaries, or
libraries with `[lib] name`, to cache them again, or, for crates of different
workspaces, give each workspace an artifact directory of its own, none inside
another:

```toml
# rust/crates/beta/Cargo.toml
[[bin]]
name = "beta-cli"
path = "src/bin/cli.rs"
```

By default Nx stores nothing for a task that fails, so the next run runs it
again. With `NX_CACHE_FAILURES=true`, your choice of an Nx setting, Nx stores
the failure and replays it, as a failure, for as long as the task's key stays
the same. A failure whose cause lies outside the key, such as a `Cargo.lock`
that changed during the run, a missing tool or the network, is then replayed
until an input of the task changes or you clear the cache with `nx reset`. No
setting makes Nx store or restore a failed task as a success.

Nx can store only files inside the repository. If Cargo's artifact directory
lies outside it, for example through `CARGO_TARGET_DIR` or a symbolic link,
`build` and `doc` run uncached, and the plugin says so. The plugin follows
symbolic links to the folder that cargo writes to, and names that folder. `doc` also runs uncached, with the same
notice, when two workspaces share one artifact directory, or one lies inside
the other's: restoring one workspace's doc folder would delete or replace the
other's files.

Where one workspace's artifact directory lies inside another's, such as
`target/x86_64-unknown-linux-gnu` inside `target`, a first build, while these
directories do not exist yet, can also fail in cargo with
`No such file or directory`. Cargo commands of the two workspaces that start
together, as Nx runs them, can get in each other's way while they create the
directories, and plain cargo does the same; the plugin's warning about such
directories says so. Run the command again: the second run finds the
directories and builds. Where every build can be a first one, as in CI, run
the command again on that error, or build such workspaces with `--parallel=1`
on a first run, or give each workspace an artifact directory of its own, none
inside another. Two workspaces with the same artifact directory do not meet
this.

The plugin has to know the folder that cargo writes to:

- Where `build.target` in Cargo's configuration or `CARGO_BUILD_TARGET`
  picks the target triple, `build` and `doc` store the files in that
  triple's folder, such as `target/x86_64-unknown-linux-musl/release`, and a
  list of triples in each triple's folder. The `targetTriple` option wins
  over both, as `--target` does for cargo.
- The plugin reads `CARGO_BUILD_TARGET`, and the artifact directory that
  `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET_DIR` or a `CARGO_HOME` with its
  own `config.toml` sets, when Nx creates the graph. Set them in the shell
  or in the repository's root `.env`, not in a `.env` file that Nx loads
  only for a task, such as one in the crate's or the workspace's folder or
  a root `.env.build`: there a cached `build` or `doc` fails before cargo
  runs, with a message that names both folders. Pass
  `--targetTriple=<triple>` instead, or set `build.target-dir` in
  `.cargo/config.toml`.
- The Nx daemon does not watch Cargo configuration files outside the
  repository, such as `~/.cargo/config.toml`. After you change the triple
  or `build.target-dir` there, a cached `build` or `doc` neither restores
  the result of the old setting nor runs: it fails before cargo runs until
  you run `nx reset`, or stop the daemon with `nx daemon --stop`.
- Where the configuration picks `host-tuple`, a target specification file,
  or a triple only in a file that `include` adds, `build` and `doc` run
  uncached, and the plugin says so. Give the triple as the `targetTriple`
  option of those targets to cache them.
- A cached `build` or `doc` refuses the `targetTriple` values `host-tuple`
  and a target specification file, whose folders cargo names otherwise.
  Pass the host's triple itself, which the message names, in place of
  `host-tuple`. For a specification file, set `cache = false` on the target.
- `build` and `doc` refuse the profiles `dev`, `test` and `bench`, whose
  artifacts Cargo puts in the folders `debug` and `release`. Leave `profile`
  unset for `dev` and `test`, and use `release` for `bench`.
- A `targetDefaults` entry in `nx.json` that sets `cache: true` on a target
  that the plugin leaves uncached fails graph creation
  ([Target defaults that reach Rust targets](targets.mara.md#target-defaults-that-reach-rust-targets)).
  A `project.json` or `package.json`, or another plugin, that does so makes
  the task fail before cargo runs, with the reason. Another plugin that takes
  away or narrows inputs or outputs fails graph creation
  ([Other plugins that reach Rust targets](targets.mara.md#other-plugins-that-reach-rust-targets)).

## Cargo's two directories

Since Cargo 1.91, intermediate files and final artifacts can live in separate
directories:

```toml
# .cargo/config.toml
[build]
build-dir = "{cargo-cache-home}/build/{workspace-path-hash}" # intermediate files
target-dir = "target" # final artifacts
```

- Of Cargo's two directories, Nx outputs point only into the **artifact
  directory**.
- The **build directory** should sit outside the repository. Nx never caches
  it; in CI, cache it with your CI system's cache
  ([Continuous integration](ci.mara.md)).
- The layout of the build directory is Cargo's business and has changed between
  Cargo versions, so the plugin never names a path inside it.
- Splitting the directories does not remove lock contention: there is still one
  lock per build directory. Batching deals with that
  ([Batching and features](execution.mara.md)).

These settings live in `.cargo/config.toml`, so plain `cargo` and rust-analyzer
use the same directories as the plugin, and a build through one is reused by
the other.

## Sharing the cache between machines

The toolchain input includes the host triple, and the target triple is an
option, so a result from Linux is never restored on macOS. Two machines with
the same triple can still differ in system libraries or linkers. If your crates
link against system libraries and you share the cache between unlike machines,
add an input that tells them apart.

## Sharing the cache between checkouts

Nx 24 can share a local cache under `~/.nx` between worktrees and clones.
Nx identifies a workspace by its Nx Cloud ID or token, Git remote, or first
commit, together with the workspace path in the repository. Without a usable
identity or home cache, each checkout keeps its own cache.

Setting `cacheDirectory`, `NX_CACHE_DIRECTORY`, `NX_WORKSPACE_DATA_DIRECTORY`,
or `NX_PROJECT_GRAPH_CACHE_DIRECTORY` disables automatic sharing. Otherwise
`nx reset` empties the shared cache for every checkout that uses it.

What a hit restores follows [What is stored](#what-is-stored):

- `check`, `lint`, `fmt-check` and `test` restore a result, the JUnit report
  of a nextest run and the terminal output, which can name the other checkout's folders, as cargo's
  `Compiling` lines do.
- `build` restores the final artifacts only: executables, `cdylib` and
  `staticlib` files. Never the `.d` files beside them, nor anything of Cargo's
  build directory. Cargo in this checkout still compiles whatever it needs
  when it next runs.
- A restored executable or library is the one that the other checkout built,
  so the absolute paths compiled into it name that checkout: a value of
  `env!("CARGO_MANIFEST_DIR")`, the folders in its debug information, and
  `file!()` in a crate that cargo compiles by absolute path, such as a path
  dependency outside the workspace. `--remap-path-prefix` in `RUSTFLAGS`
  rewrites the source paths, but not what `env!` returns, and `RUSTFLAGS` is
  part of the key, so a value that names the checkout gives each checkout
  keys of its own.

Where artifacts have to come from the checkout they run in, give `build` a key
that names the checkout. A `runtime` input that prints the folder Nx runs it
in does that, for every member of a workspace at once:

```toml
# rust/Cargo.toml
[workspace.metadata.nx.targets.build]
inputs = ["...", { runtime = "pwd" }]
```

This also separates remote `build` entries by path. Checkouts at the same
path, even on different machines, still share a key. Other targets keep their
existing keys. To bypass the cache for one run, use `--skip-nx-cache`.

A cache directory of its own separates only the local cache. After a local
miss Nx still asks a remote cache for the same key, so a checkout with its own
directory can restore another checkout's or CI's artifacts from there. In
`nx.json`, a relative `cacheDirectory` is read against each checkout's folder:

```json
{
  "cacheDirectory": ".nx/cache"
}
```

Nx hashes `nx.json` into every key, so each task runs once more after the
change. For one shell or one command, `NX_CACHE_DIRECTORY` does the same and
wins over `cacheDirectory`. The Nx daemon keeps the directories that it chose
when it started, also when later commands set the variable. Stop a running
daemon first with `nx daemon --stop` and then set the variable for every
command in that checkout, or set `NX_DAEMON=false` with it:

```sh
NX_CACHE_DIRECTORY=.nx/cache NX_DAEMON=false nx run-many -t build test
```

## Requirements

---

<a id="01M78FHG7F5EMJYNVQRAZX9C63"></a>

### Hash crate files, configuration, and dependencies

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-INPUT-FILES                                                  |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Each cached target hashes the crate's files, applicable workspace and tool
configuration, and the sources and workspace manifests of its normal, build, and
dev dependencies. Path dependencies and local replacements count even without an
Nx project or graph edge. Generated outputs, ignored files without a declaration,
and explicit exclusions do not count. [Lockfile inputs](#lockfile-changes) replace
the workspace lockfile itself.

With `workspace-build` or `cargo`, every cached target that reads lockfile
digests also hashes every visible member manifest. It hashes the external
path dependencies and local replacements of all Cargo members, including
members ignored by Nx or excluded by the plugin entry. Include their declared
inputs and follow normal and build path dependencies beyond the workspace.
For crates Nx cannot see, include the variables and commands that Cargo reports.

When Nx sees a symlink in place of a Cargo configuration file, an included
one, a toolchain file or a manifest of the workspace, read through the link
at each cache lookup of the workspace's targets, and declare every visible file
and link behind it for `nx affected`. Restore no result while the content differs
from the one that the project graph was created with.

If Cargo cannot report a path dependency reached only through ignored or
excluded members, leave the affected workspace's targets that would read
lockfile digests uncached. Keep `fmt-check` cacheable.

Each key covers the versions of nx-rust that infer the target and run its
executor. If the plugin cannot determine either version, it disables caching
for the target.

When creating the graph, the plugin warns about build or check settings in
[external or ignored Cargo configuration](#cargo-configuration-that-nx-does-not-hash).
It also warns when Nx ignores the selected [Clippy](#unhashed-clippy-configuration)
or [rustfmt](#unhashed-rustfmt-configuration) file, when either tool finds
a file above the repository, or when rustfmt selects a user file outside
the crate's inputs. For a selected symlink with a visible target inside
the crate or a dependency, declare the target and skip the warning.
Read through each covered link at cache lookup, even when Nx ignores
the link, so edits and redirects change the key when the content changes.
An explicit `CLIPPY_CONF_DIR` at graph creation suppresses
the Clippy warning because the runtime input hashes the selection.
Report each uncovered file once at graph creation. Repeat the Clippy warning
on the crate's `lint` task and on direct and transitive consumers in the
same Cargo workspace. Follow normal path dependencies and those of build
scripts, even through crates outside that workspace.
When `allTargets` is true, also follow the linted crate's own dev dependencies.
Only the crate whose sources select a rustfmt file repeats its warning on
`fmt-check` and `fmt`.
By default, Nx hashes neither these files nor their warnings, an
[accepted cache risk](decisions.mara.md#01M78FHG7F36BVH0EP3K2REH3E).
A `[patch]` in `$CARGO_HOME/config.toml` can still change a crate's key
because Nx hashes the dependency that Cargo selects.

---

<a id="01M78FHG7FB30V9FZNFF0TFHC1"></a>

### Hash a fixed, extendable list of environment variables

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-ENV-ALLOWLIST                                                |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Each key includes the [listed variables](#environment-variables) for its target,
plus the variables and command outputs the repository declares. Unrelated
environment changes leave the key unchanged.

Names outside the shell's identifier syntax count too. Environment values use Node's UTF-8 conversion. Invalid UTF-8 on a runtime command's output or error stream stops Nx hashing.

---

<a id="01M78FHG7FRC3KSSDACETE745J"></a>

### Key each task on the toolchain it uses

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-TOOLCHAIN-KEY                                                |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Each cache key identifies the Rust toolchain and compiler that Cargo uses in the
workspace root with the task's environment. `doc` and `test` also identify
rustdoc. A toolchain update invalidates only the tasks that use it.

If a plugin probe fails, its key must miss or the task must fail before it can store a success. This includes a shell that exits before it prints anything and every hash Nx uses to store the result, even after a batch runs.

---

<a id="01M78FHG7FR6HKPFNAN6P607RX"></a>

### Cache results and final artifacts only

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-CACHE-OUTPUTS                                                |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Nx stores and restores task results and declared final artifacts only. A cache hit
leaves Cargo's intermediate files untouched.

---

<a id="01M78FHG7F5VCD6HDS9R6HDS3Z"></a>

### Leave plain cargo behaviour unchanged

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-CARGO-UNCHANGED                                             |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Nx uses the same build directory and default flags as plain `cargo`.
Whole-workspace builds, `napi-build`, and `wasm-build` stage final artifacts
separately. `build` installs only the requested crates' artifacts. Only explicit
artifact targets generate files in a crate, such as a Node addon or a wasm
package.

---

<a id="01M7DPAR45N7ZNQ7JRNAWTWPTQ"></a>

### Show the cargo command of a task when Nx runs verbosely

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-VERBOSE-COMMAND                                             |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

With `--verbose` or `NX_VERBOSE_LOGGING=true`, each task prints a POSIX shell
command before each Cargo step, including the working directory, arguments, and
variables the plugin sets. Otherwise it omits the command. Verbosity leaves the
cache key unchanged.

---

<a id="01M78FHG7FC47G6VCHVQBY6JT2"></a>

### Hash the declared files outside a crate that build scripts and macros read

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-BUILD-SCRIPT-INPUTS                                          |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Workspace and crate `fileInputs` combine from the first run. Their files affect
every cached target of the crate and its dependents, even across project
boundaries. Ignored files change keys, but root ignore rules can prevent `nx
affected` from selecting tasks. Explicit symlinks count by destination. Wildcards
do not track changes through symlinks.

---

<a id="01M7AE8CZ89406C7ZQ4FS2ST0V"></a>

### Reject a declared file pattern that Nx cannot hash

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-FILE-INPUTS-HASHABLE                                         |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Graph creation rejects `fileInputs` outside the repository or inside Cargo's build
or artifact directories. It names the manifest and pattern. A pattern spanning
nested projects must cover their matching files or fail with the affected crates,
project, and pattern to add.

---

<a id="01M7ACMK1QH5F72B0567M3WNP1"></a>

### Fail a build that read a repository file outside its inputs

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-BUILD-INPUT-CHECK                                            |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

After Cargo succeeds, check each crate's identifiable library and binary
dependency files against the task's inputs, even after a no-op build.
Match inputs and list recorded directories from a scan that starts after
the group's Cargo calls, even when another Nx process is scanning.
Follow symlinks and skip Cargo outputs and ignored files inside directory records.

Fail each task with uncovered repository files. Report the paths and the
declaration to add. If inspection fails, fail the tasks without a result.
On an explicitly enabled newer Nx major, warn if the required Nx APIs
are unavailable.
