# nx-rust documentation

These pages are both the user guide and the engineering specification of
`@convesoft/nx-rust`, an Nx plugin that makes Cargo workspaces first-class Nx
projects while Cargo stays the build tool. Each topic page opens with guidance
for users, followed by the requirements for that topic.

> **Status:** milestones 0.1 to 0.5 of the [roadmap](product.mara.md#roadmap)
> are implemented on `main`, and 1.0 release candidates are published on npm
> under the `next` dist-tag (`nx add @convesoft/nx-rust@next`).

## For users

| Page                                          | What it covers                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [What nx-rust is](product.mara.md)            | Purpose, audience, principles, roadmap, what the plugin deliberately does not do, goals    |
| [Setup and compatibility](setup.mara.md)      | Supported versions, tools you need, adding the plugin, generators and error messages       |
| [Workspaces and projects](workspaces.mara.md) | How Cargo workspaces and crates become Nx projects, project names and the dependency graph |
| [Configuration](configuration.mara.md)        | Overrides in `Cargo.toml`, plugin options and target names                                 |
| [Targets](targets.mara.md)                    | The targets of crates and workspaces, and why crates have no `^build`                      |
| [Caching](caching.mara.md)                    | What goes into a cache key, what is stored, and Cargo's two directories                    |
| [Batching and features](execution.mara.md)    | A few cargo commands per group of tasks instead of one per crate, and feature unification  |
| [Testing](testing.mara.md)                    | Test runners, affected tests and how the cache stays honest                                |
| [napi and wasm artifacts](artifacts.mara.md)  | Node addons and wasm packages for JS consumers                                             |
| [Releasing](release.mara.md)                  | Versioning and publishing crates with Nx release                                           |
| [Continuous integration](ci.mara.md)          | What to cache where, and how to refresh the coverage baseline                              |

## For contributors

Read [Decisions and risks](decisions.mara.md) for the choices behind a
requirement and the limits that remain. [Verification](verification.mara.md)
explains how to locate and run the checks.

[Mara](https://github.com/convesoft/mara) tracks goals (`GOAL`), requirements
(`REQ`), decisions (`ADR`), and risks (`RISK`). Follow a requirement's
`Contributes to` link to see which goal it serves. An accepted item records
an agreement. Drafts remain open for discussion. Retired items no longer apply.

The [zban backlog](https://github.com/convesoft/nx-rust/tree/main/.zban) tracks work and records verification results.
