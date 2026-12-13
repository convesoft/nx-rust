# Releasing

Use [Nx release](https://nx.dev/features/manage-releases) for both crates
and JS packages. Nx determines version bumps, writes changelogs, and creates
the Git commit and tag. nx-rust updates Cargo manifests and lockfiles and
runs `cargo publish`.

```sh
nx release                     # versions, changelogs, commit and tag, then asks whether to publish
nx release --yes               # the same, and publishes without asking
nx release publish --dry-run   # check what publishing the committed versions would upload
```

## Setting it up

Configure releases in `nx.json` or the crate's `project.json`. Each crate
already names the plugin's version actions. You can omit `versionActions`.
A Rust-only repository does not need `@nx/js`.

```json
{
  "release": {
    "groups": {
      "crates": {
        "projects": ["core", "api", "cli"],
        "projectsRelationship": "fixed"
      }
    },
    "git": { "commit": true, "tag": true }
  }
}
```

- Commit before publishing. `nx release` commits and tags by default.
  `nx release version` alone only stages changes. To run it separately,
  replace `release.git` with `release.version.git` or omit both and run
  `nx release version --git-commit --git-tag --stage-changes`.
  Only `nx release` accepts `release.git`. Only the version subcommand
  accepts `release.version.git`.
- Put all crates with `version.workspace = true` in one group with
  `"projectsRelationship": "fixed"`. Otherwise versioning stops before
  writing files.
- Exclude virtual workspace projects such as `cargo-workspace` from release
  groups. They have no version.

## Versioning

`nx release version` reads current versions from Cargo manifests by default.

| What changes                                  | Result                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Crate version                                 | Nx writes `[package].version` or the shared `[workspace.package].version`                                         |
| Normal or build dependency with a version     | Nx bumps the dependent too, by a patch by default under `updateDependents`                                        |
| Dev-dependency or versionless path dependency | No dependent bump                                                                                                 |
| Version requirement on a bumped crate         | Nx updates it across workspaces, including `[workspace.dependencies]` and crates outside the release              |
| Existing `Cargo.lock`                         | Nx updates it if a manifest changed or it locks a bumped crate by path. Other locked packages keep their versions |

The result depends on the original requirement and the new version.

| Requirement            | New version | Result                                                                          |
| ---------------------- | ----------- | ------------------------------------------------------------------------------- |
| `0.1.0`, `^0.1`        | 0.1.4       | Kept: it still matches (Nx's `preserveMatchingDependencyRanges`, on by default) |
| `0.1.0`                | 0.2.0       | `0.2.0`                                                                         |
| `^0.1`                 | 0.2.0       | `^0.2.0`                                                                        |
| `~0.1.0`               | 0.2.0       | `~0.2.0`                                                                        |
| `=0.1.0`               | 0.1.4       | `=0.1.4`                                                                        |
| `>=0.1, <0.2`, `0.1.*` | 0.1.4       | Kept, also with `preserveMatchingDependencyRanges` off; the output names it     |
| `>=0.1, <0.2`, `0.1.*` | 0.2.0       | Versioning stops before it writes anything, naming the manifest                 |

Nx preserves comments and layout. You can use `git-tag` as the current
version resolver. The `registry` resolver is unsupported. `versionPrefix`
and `manifestRootsToUpdate` have no effect.

The crate containing a requirement controls `preserveMatchingDependencyRanges`.
For `[workspace.dependencies]` and crates outside the release, the bumped
crate controls it.

Versioning also checks references outside dependency tables.

| Place that names a bumped crate                                                                                          | What happens                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `[patch.<source>]` entry with `path` and `version`, in a root manifest                                                   | The requirement is updated by the rules above; it makes no crate a dependent                                                   |
| The same in a `.cargo/config.toml` that cargo reads, inside the repository                                               | The same                                                                                                                       |
| The same in a Cargo configuration outside the repository, such as the Cargo home's                                       | Kept where it still matches; otherwise versioning stops, naming the file                                                       |
| `[replace]` entry whose `path` names the crate                                                                           | Versioning stops: cargo takes a replacement only with the version it replaces; use `[patch]`                                   |
| A registry requirement that a `[patch]` redirects to the crate, by `crates-io`, a registry's name or an index or git URL | Kept where the new version still matches it; otherwise versioning stops, because cargo would quietly take the registry's crate |
| `[profile.<name>.package."<crate>@<version>"]`, also by `file://` URL                                                    | Versioning stops where the new version leaves it; write the table without the version                                          |

Two cross-group limits apply when you use conventional commits or version
plans. An explicit bump such as `nx release version minor` applies to every
crate in the run.

- Nx can bump an otherwise unchanged fixed group if it depends on an
  already bumped group, even through a dev-dependency. The output names
  the group and the dependency.
- A crate in an independent group can miss a bump when its dependency in
  a fixed group changes. If a requirement would change without a new
  version in this release, versioning stops before it writes files.
  Give the dependent its own version plan or conventional commit.
  Check `updateDependents` if you set it to `"never"`.

Before writing, nx-rust checks that files are readable, lockfiles contain
valid TOML, and each destination is writable and inside the repository.
It follows symbolic links and stages the destination under its own path.
A write failure such as a full disk can still leave unstaged changes.

Nx refreshes existing lockfiles last with `cargo update --workspace`,
even in locked mode. This can require registry access. If Cargo fails,
Nx stops without committing or tagging. Changed manifests and any updated
lockfiles stay unstaged. Run the printed commands at the Nx workspace root
in a POSIX shell. Choose one recovery path.

- To finish the release, run the suggested `cargo update --workspace`
  command for each failed workspace before committing.
- To undo the release, review the changes before running the suggested
  `git checkout --` command. Restore any listed untracked files by hand.

## Publishing

`nx release publish` runs `nx-release-publish` for eligible crates. Nx requires
this name, so `targetNames` cannot change it. Crates with `publish = false` and
cargo-hakari hack crates have no publish target.

```text
nx release publish
  core:nx-release-publish  ┐
  api:nx-release-publish   ├─ rust/             ->  cargo publish --locked -p core -p api -p cli
  cli:nx-release-publish   ┘
  xtask:nx-release-publish ── tools/xtask/      ->  cargo publish --locked -p xtask
```

Within each release group, nx-rust batches crates by Cargo workspace and
registry. Nx runs dependency groups first. The plugin runs dependency calls
first. Cargo checks all crates in a call before uploading any and waits for
each upload to appear in the index.

- Before starting a group, nx-rust checks [registry settings](#registries)
  for dependencies within the repository. A mismatch blocks the group.
- Before each call, local normal and build dependencies must already have
  their current version in the declared registry or publish in that call.
  Otherwise the error names the dependency to publish first.
- Rerun after a partial publish to upload the remaining crates. nx-rust
  skips versions already in the registry.
- Every call uses `--locked`. For a stale lockfile, run `nx release version`.
  Keep tracked files out of Cargo's build directory, where Cargo writes
  packaged crates.
- Leave `nx-release-publish` uncached. A cache hit can skip an upload even
  when you switch registries. If graph creation fails, remove `"cache": true`
  from the target in `project.json` or `package.json`, or remove `cache = true`
  from the target table in the crate's or workspace's `Cargo.toml`. If another
  plugin enables caching for this target, change its configuration in `nx.json`.
- npm flags `--tag`, `--access`, and `--otp` produce warnings. The
  `--registry` flag stops crate tasks before Cargo runs.

Commit your changes first. nx-rust never passes `--allow-dirty` and relies
on Cargo to check the working tree. Cargo 1.91.0 can publish uncommitted
changes in a workspace below the Git root. Versions 1.97.1 through 1.100.0
refused them in testing. Versions 1.92 through 1.96 remain untested.

### Registries

Cargo's registry settings determine where each crate goes. nx-rust checks
that registry before uploading.

| Setting                                                                                                | Where the crate goes                                                    |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `CARGO_REGISTRY_DEFAULT=my-registry` in the environment, or `registry.default` in `.cargo/config.toml` | There; a crate whose `publish` list leaves that registry out is refused |
| `publish = ["my-registry"]` in the crate's `Cargo.toml`, and no default                                | `my-registry`                                                           |
| None of these                                                                                          | crates.io                                                               |

Cargo uses its own credentials. For private registries, run
`cargo login --registry my-registry`, set `CARGO_REGISTRIES_MY_REGISTRY_TOKEN`,
or use a credential provider. `CARGO_REGISTRY_TOKEN` applies only to
crates.io. Plain `cargo login` uses `registry.default` or falls back to crates.io.

For a dependency outside crates.io, declare the registry on the dependency
itself. Use `[workspace.dependencies]` for inherited entries.

```toml
[dependencies]
core = { path = "../core", version = "0.3.0", registry = "my-registry" }
```

Without `registry`, the published crate points to crates.io even if your
machine uses a mirror or publishes both crates elsewhere. Configure the
named registry wherever you build the workspace.

A crate's dotenv files can change its destination. nx-rust compares the
dependency entry with the registry chosen by the dependency's own publish
task. If they differ or the plugin cannot establish that they agree, the
group stops before upload. The diagnostic identifies both crates, registries,
and settings.

```text
core:nx-release-publish: core depends on base through the entry in rust/Cargo.toml, which points to the registry `alpha`, while base is published to the registry `beta`, which CARGO_REGISTRY_DEFAULT chooses in the environment of base:nx-release-publish, set by rust/crates/base/.env, and @convesoft/nx-rust cannot establish that these are one registry: …
```

Earlier groups stay published. With `NX_BATCH_MODE=false`, or for a dependency
in another group or outside the run, differing dotenv settings can block
publishing even if the registries would agree. For a dependency outside the
run, every publish configuration and the unconfigured task must agree.
Use shared environment variables or `.cargo/config.toml`, or publish the
crates in one batch.

Avoid [dotenv references](execution.mara.md#dotenv-files) to values that vary
by task, such as `CARGO_REGISTRY_DEFAULT=team-${NX_TASK_TARGET_CONFIGURATION}`.
These fail before Cargo runs.

```text
base:nx-release-publish: rust/crates/base/.env.nx-release-publish makes Nx look up NX_TASK_TARGET_CONFIGURATION where it expands CARGO_REGISTRY_DEFAULT, and NX_TASK_TARGET_CONFIGURATION has a value there that depends on how the task runs: …
```

Name the registry directly or refer to a variable you set for the command.
If nx-rust cannot verify that Cargo queried the upload registry, it stops
the crate and its dependents. To avoid ambiguous results, follow these rules.

- Use the same name for a registry in every Cargo workspace.
- Disable source replacement for the destination registry in the publishing job.
- For dependencies across Cargo workspaces on a private registry, set a
  shared index URL with `CARGO_REGISTRIES_MY_REGISTRY_INDEX`.
- Publish online so Cargo reports which registry it queried.

Nx's npm `registry` option takes a URL. Cargo expects a registry name.
The option stops crate tasks whether it comes from the command line,
`project.json`, or `targetDefaults`. For a single run, set Cargo's default.

```sh
CARGO_REGISTRY_DEFAULT=my-registry nx release publish
```

For npm packages, use `.npmrc`, a `targetDefaults` entry for
`@nx/js:release-publish`, or a separate command such as
`nx release publish --groups npm-packages --registry https://npm.example.com/`.
A default keyed by `nx-release-publish` also reaches crates unless the
`@convesoft/nx-rust:release-publish` entry added by `init` takes precedence.

### What a dry run shows

`nx release version --dry-run` and `nx release --dry-run` write no versions.
Commit the new versions before running `nx release publish --dry-run`.

The publish dry run packages and checks crates without uploading or changing
tracked files outside Cargo's build directory. Cargo checks new dependency
versions within one call. If another call would publish the required version,
the dependent task succeeds without checking the crate. It names the missing
version and the task that would publish it. A dry run cannot check server-side
upload rules or index delays.

### Dependencies that are not published

If a versioned dependency in the repository cannot publish to its declared
registry, Cargo could resolve an unrelated crate of the same name. The plugin
stops the dependent and its dependents in the same call before Cargo runs,
including in a dry run.

```text
core:nx-release-publish: core depends on internal through the entry in rust/Cargo.toml, which points to the registry `my-registry`, and internal is not published there: rust/crates/internal/Cargo.toml sets `publish = false`. Nothing was uploaded for core: …
  To publish it, publish internal to the registry `my-registry` as well, by removing `publish = false` from its manifest; or make internal no normal or build dependency of core.
```

If the dependency allows other registries, you can point its entry at one of
them instead.

The plugin never publishes the [cargo-hakari](https://docs.rs/cargo-hakari)
hack crate named by `hakari-package` in `.config/hakari.toml`, regardless of
`featureUnification`. `cargo hakari init` sets `publish = false`, and
`cargo hakari manage-deps` adds a versioned dependency on it to other members.
Choose one way to publish those members.

- Publish a stub of the hack crate once, under your own name and without
  `publish = false`. Publish it outside Nx before publishing dependents.
- Run `cargo hakari publish -p <crate>` outside Nx.

## What is not part of it

- Publishing napi and wasm packages to npm.
- Reading current versions from the registry.
- Installing cargo-hakari, cargo-edit, or other tools.

## Requirements

---

<a id="01M78FHG7F358GRCJTK5Y6AQMR"></a>

### Version and publish crates through Nx release

| Type           | Requirement                                                     |
| -------------- | --------------------------------------------------------------- |
| ID             | REQ-RELEASE                                                     |
| Status         | Accepted                                                        |
| Enforcement    | behavioral                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

`nx release version` updates crate versions, versioned normal and build
dependents, affected requirements across workspaces, and existing lockfiles.
It keeps inherited versions together and unrelated locked packages fixed.
A failed preflight check or a dry run writes nothing. If a lockfile update
fails after manifest writes, the command explains how to recover.

The inferred `nx-release-publish` target has `cache: false`. If an override
enables caching for the Rust publish executor, graph creation fails before
Nx can look up a cached result or upload a crate. The error names the target
and explains how to remove the override.

`nx release publish` uses Cargo's registry for each crate. It skips versions
already present, private crates, and cargo-hakari hack crates. An ambiguous
or mismatched dependency registry blocks the release group. Before each
upload, required local dependencies must exist at their declared registry
or publish in the same call. Nx's `registry` option fails the crate's task.

Publish tasks use the same dotenv check as other Cargo tasks, including
during dry runs. In a batch, a refused task blocks its dependents. Unrelated
crates can still publish.

Publishing leaves tracked files outside Cargo's build directory unchanged.
A dry run uploads nothing and reports crates it cannot check across calls.
