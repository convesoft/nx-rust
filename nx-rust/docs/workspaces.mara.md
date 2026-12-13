# Workspaces and projects

nx-rust reads Cargo workspace membership and creates an Nx project for each
member. No crate needs a `project.json`.

```text
.
├── nx.json
├── apps/web/                  JS app                -> project "web"
├── rust/                      a Cargo workspace     -> workspace project "rust"
│   ├── Cargo.toml             [workspace] members = ["crates/*"]
│   ├── Cargo.lock
│   └── crates/
│       ├── api/                                     -> project "api"
│       └── core/                                    -> project "core"
└── tools/xtask/               a standalone crate    -> project "xtask"
    ├── Cargo.toml
    └── Cargo.lock
```

## How workspaces are found

A repository can have any number of Cargo workspaces at any depth. Each
time Nx builds the graph, nx-rust runs `cargo metadata --no-deps` in each
workspace. If the plugin entry receives only member manifests, it needs
another call to find the workspace root. Discovery downloads no crates
and leaves `Cargo.lock` unchanged.

Each workspace has its own lockfile, toolchain settings, build directories,
batches and coverage baseline. A crate outside a workspace, or one excluded
by Cargo's `exclude`, forms its own workspace. Two such crates do not share
compiled dependencies by default.

Every machine that runs Nx [needs Cargo](setup.mara.md). If metadata fails,
the graph fails with Cargo's message. Graph creation never installs a
toolchain. If `rust-toolchain.toml` names a missing toolchain, run
`rustup toolchain install` in the workspace root. Plain `cargo` still
installs it as before.

### Skip crates in Nx

Use the plugin's [exclude patterns](configuration.mara.md#excluding-crates)
for generated or checked-in crates. The plugin also skips manifests ignored
by `.gitignore` or `.nxignore`.

`cargo vendor` writes `.cargo-checksum.json` beside each manifest. The
plugin skips these crates without invoking Cargo for each one. If Cargo
lists a vendored crate as a member through a path dependency, it gets a
project like any other member. To skip the entire directory, add an
`exclude` pattern or a rule in `.nxignore`. To build with vendored sources,
add the `[source]` tables that `cargo vendor` prints to `.cargo/config.toml`.

If a project depends on a skipped crate by path, the skipped crate's files
still count toward the [cache key](caching.mara.md). The project also gets
edges to projects it reaches through that crate. A broken manifest can
therefore fail the graph even under an excluded path.

Sometimes Cargo can build a path dependency but cannot report its metadata.
The plugin warns and skips the dependencies behind that crate. If the
crate sits inside another workspace without belonging to it, list it under
`members` or `exclude`. If `package.workspace` points to a missing folder or
a manifest without `[workspace]`, correct the path.

## Project names

Projects default to their crate names. If names collide, Nx stops graph
creation and lists the conflicting folders. When nx-rust recognizes the
collision it also names the manifests and suggests fixes. To rename one
project, set `name` in the crate's manifest.

```toml
# tools/api/Cargo.toml - a second crate called "api"
[package.metadata.nx]
name = "tools-api"
```

Use a prefix to rename all members of one workspace.

```toml
# tools/Cargo.toml
[workspace.metadata.nx]
namePrefix = "tools-" # "api" becomes "tools-api"
```

Include the separator in the prefix. An explicit crate `name` overrides the
prefix. Cargo still selects the crate by package ID specification, or by
package name for `cargo fmt`.

In a mixed project, Nx uses the name in `project.json` first, then the
name from `package.json`, then the name nx-rust supplies. To rename such a
project, edit `name` in `project.json` or `nx.name` in `package.json`.
For collisions with JS projects or between three or more projects, use
Nx's list of folders. The plugin's report may be incomplete.

## Workspace-level tasks

Each workspace has one project at its root for [workspace targets](targets.mara.md#workspace-level-targets).
It depends on every other member. If the root manifest defines a crate,
that crate's project hosts the targets. These include documentation,
`cargo audit`, `cargo deny`, lockfile updates and the coverage baseline
for `affectedTests`. Each crate has its own `fmt` and `fmt-check`.

The `lockfile` task lets Cargo update `Cargo.lock` and produces a digest per
crate. All cached crate tasks except `fmt-check` wait for that digest. With
`hakari`, a dependency update reruns only the crates it reaches. With
`workspace-build` or `cargo`, it reruns all members. See
[lockfile changes](caching.mara.md#lockfile-changes). With `hakari`, the
workspace's [hakari-check task](execution.mara.md#when-the-hack-crate-is-enough)
also checks the hack crate before crate tasks run.

When the root manifest defines no crate, the project name comes from the
workspace path. Each slash becomes a hyphen. For example, `rust/` gives
`rust` and `services/billing/` gives `services-billing`. A workspace at the
Nx root uses `cargo-workspace`. The workspace prefix applies only to members.
Set the workspace project's name, tags and targets in its `project` table.

```toml
# services/billing/Cargo.toml
[workspace]
members = ["crates/*"]

[workspace.metadata.nx.project]
name = "billing-rust"
tags = ["scope:billing"]

[workspace.metadata.nx.project.targets.sqlx-prepare]
command = "cargo sqlx prepare --workspace"
```

If the root manifest defines a crate, configure it in
`[package.metadata.nx]`. A workspace `project` table then fails graph creation.

Choose a name that avoids commas, colons and a leading `!`. Commas and
`!` affect `--projects`, and `:` separates the project from the target in
`nx run`. Check for collisions. For example, `services/billing/` and
`services-billing/` both give `services-billing`. A folder named
`cargo-workspace/` conflicts with the default at the Nx root.

If Nx already knows the workspace folder as a project, it merges the two.
[Project name precedence](#project-names) still applies. Nx reads
`package.json` when the package manager's workspace patterns include it
or when a `project.json` sits beside it. At the Nx root, an `nx` key in
`package.json` also suffices.

Run `nx run rust:audit` for one workspace or `nx run-many -t audit` for all.
Nx accepts a folder such as `nx audit services/billing` unless that path
matches a project name. Inside the folder, use `nx audit`. At the Nx root,
use `nx audit .`.

## The dependency graph

Nx includes normal, build and dev-dependencies. A change to a crate used
only in tests still invalidates those tests. A path dependency into another
workspace points to the same project that runs its own tests there.

`nx graph` shows local crates. The [lockfile task](caching.mara.md#lockfile-changes)
tracks external versions for each crate's cache key.

Cargo permits a dev-dependency to depend back on a crate. Nx preserves that
edge. Only a task cycle fails execution. The [inferred targets](targets.mara.md)
avoid dependencies on other crates' tasks. If a custom `dependsOn` creates
a cycle, Nx names the tasks involved.

### Local replacements

A local crate can replace a registry or Git dependency through `[patch]`,
`[replace]` or `paths`. The plugin reads the workspace manifest and Cargo
configuration. It links matching dependencies to their replacements.
Transitive registry dependencies can also reach a replacement, so every
member with a registry or Git dependency may get an edge. Expect more
edges than `cargo tree`.

When a replacement would create a forbidden cycle, the crate's files and
its dependencies count as inputs instead. If the replacement has no
project, its files still count. Its consumers also depend on projects
reachable through its path dependencies.

For `paths`, Cargo and nx-rust skip hidden folders, folders containing
`.git` and `target` folders beside a `Cargo.toml`. Path dependencies of the
crates they find count even outside the listed directory.

A replacement in your Cargo home's `config.toml` or an ignored
`.cargo/config.toml` produces a warning. Nx cannot see changes to that file.
Stop ignoring it or run `nx reset` after edits.

## Requirements

---

<a id="01M78FHG7FTJGK8AM848F0DHR4"></a>

### Infer an Nx project for every workspace member

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-INFERRED-PROJECTS                                           |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Infer each included workspace member's project at its crate directory. Derive its name, targets and dependencies from Cargo metadata. The plugin neither requires nor creates per-crate Nx files. In mixed projects, Nx applies `package.json` and `project.json` last.

---

<a id="01M78FHG7FM0VMSF1ZZQBRH77A"></a>

### Support any number of Cargo workspaces anywhere

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-MULTI-WORKSPACE                                             |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Discover Cargo workspaces at any depth, including the repository root. Treat standalone crates and crates excluded by Cargo as one-member workspaces. Keep each workspace's toolchain, lockfile, build directories, batches and coverage baseline separate. Run `cargo metadata` once per workspace, twice if the plugin entry receives only member manifests.

---

<a id="01M78FHG7F66H6NHB2TKC89D15"></a>

### Keep a crate one project across workspaces

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-CROSS-WORKSPACE-DEPS                                        |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

A path dependency across workspaces links the consumer to the crate's single Nx project. The crate's own tasks run in the workspace that lists it as a member.

---

<a id="01M78FHG7FG8P6G2HEZA4XB0FT"></a>

### Leave ignored, excluded and vendored crates alone

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-SKIP-CRATES                                                 |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Create no projects for manifests that `.gitignore`, `.nxignore` or the plugin entry excludes. Skip crates with `.cargo-checksum.json` unless Cargo lists them as workspace members.

---

<a id="01M78FHG7FHKQE34YBKH1C5WSN"></a>

### Name projects after crates and fail on collisions

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-PROJECT-NAMES                                               |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Default to the crate name, or the workspace path for a virtual root. Honor name overrides, workspace prefixes and names Nx reads from project files. Fail the graph on collisions and identify the conflicting folders. Report manifest paths and remedies for collisions the plugin detects. Nx renames never change the package Cargo selects.

---

<a id="01M78FHG7FEH8W5X747EMPM5B1"></a>

### Give each workspace one project for workspace-level tasks

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-WORKSPACE-PROJECT                                           |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Root workspace targets at the workspace folder on one project that depends on every other member. If the root manifest defines a crate, reuse that crate's project.

---

<a id="01M78FHG7FCAFQC6190Y3J4B5A"></a>

### Put every kind of Cargo dependency in the graph

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-DEPENDENCY-EDGES                                            |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Include normal, build and dev-dependency edges between projects, including cycles Cargo allows. Link each possible consumer to local replacements from `[patch]`, `[replace]` and `paths`. When a replacement edge would create a forbidden cycle, include its files in the cache key instead.

---

<a id="01M78FHG7FCVSEDGQW30RSSCMA"></a>

### Invalidate a crate only for the external dependencies it uses

| Type           | Requirement                                                      |
| -------------- | ---------------------------------------------------------------- |
| ID             | REQ-EXTERNAL-DEPS                                                |
| Status         | Accepted                                                         |
| Enforcement    | behavioral                                                       |
| Contributes to | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Hash direct and transitive lockfile dependencies within the crate's workspace. Include all members' resolutions for workspace-wide features. Unrelated lockfile changes leave the key unchanged. A lockfile edit selects the workspace's cached tasks for `nx affected`, allowing hits for unchanged keys.

Never restore or store a success under a stale lockfile key. If the lockfile changes during the run, do not cache results under outdated digests. Only `NX_CACHE_FAILURES=true` permits caching a failure under such a key.
