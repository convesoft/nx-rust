---
title: Keep the JUnit reports of a test target's configurations apart
status: done
type: bug
created_at: 2026-12-24T14:45:24Z
closed_at: 2026-12-24T14:53:33Z
---

Goal: a run of `test` in a named configuration leaves the report of the default run, and of other configurations, in place.

Context: `junitReportPath` (`nx-rust/src/graph/outputs.ts`) names the report by crate only, and `configureCaching` declares that one path as the output of `test` in every configuration. `test:all-features`, which every crate has, or a `performance` configuration in Cargo metadata, therefore replaces the report of the full run, and a result from the cache restores its report over the other's. Traced in the code for convesoft/mara, where `nx run mara:test:performance` follows the full suite. Follows nxr-568zyn.

- [x] A fixture shows the overwritten report before the fix
- [x] Each configuration has a path of its own, which cannot be the path of another configuration, crate or workspace
- [x] The output that Nx stores and restores is that of the configuration that ran
- [x] `REQ-TEST-REPORTS`, `ADR-CRATE-TEST-REPORTS` and the testing page say where the reports are

## Summary of Changes

- A configuration of `test` keeps its reports in `<artifact directory>/nx-rust/junit/configurations/<name>/`. The default run's path is unchanged. Special characters of the name are percent-encoded, because Nx reads some of them as a glob pattern.
- The plugin sets the folder in a new option, `junitFolder`, and the declared output reads it, as Nx can vary an output by configuration only through an option. Neither Cargo metadata nor the Nx configuration can set it, and a run that gives it another value, on the command line or through forwarded options, fails before Cargo runs.
- Folders stay apart also where workspaces share an artifact directory, and where two names differ only in case.
- A configuration that only `nx.json` or a `project.json` defines still writes to the default file, because the plugin does not know it when it creates the target. The guide says so.
- Updated `REQ-TEST-REPORTS`, `ADR-CRATE-TEST-REPORTS`, `REQ-UNKNOWN-METADATA-OPTIONS` and the testing page.

Checks: `pnpm nx run-many -t build lint test`, `pnpm nx format:check --all`, `pnpm nx e2e nx-rust-e2e`, Mara schema and project validation, `zban check`. The new test failed before the change: the run of one test target replaced the full run's report.
