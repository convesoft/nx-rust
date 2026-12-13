---
title: Check whether napi CLI dependencies affect cached artifacts
status: done
type: task
priority: deferred
tags:
  - backlog
discovered_from: nxr-tv3r95
created_at: 2026-11-16T17:05:24Z
closed_at: 2026-12-13T17:40:21Z
---

The runtime input tracks the CLI version resolved from the crate. A JS lockfile can change a CLI dependency without changing that version.

- [x] Hold `@napi-rs/cli` fixed and vary a transitive dependency. Compare the generated types, bindings and real Nx hashes.
- [x] Decide whether to use `externalDependencies` when Nx has the package node. Check the fallback where it does not. Record the evidence and any change to the contract.

See `REQ-ARTIFACT-CACHE`, `RISK-NAPI-TOOLING`.

## Probe and decision

Nx 24.0.6, the local napi-addons fixture with namespaces alpha and zeta, and @napi-rs/cli 3.10.12 throughout. I ran addon-a:napi-build with --skip-nx-cache, compared index.d.ts and index.js, and used FixtureWorkspace.hashTasks with a pnpm lockfile and @nx/js.analyzeLockfile on and off.

- Overriding semver 7.8.6 with the locally installed 7.8.5 left both files byte-identical. With the CLI node, adding externalDependencies changed the task hash from 14124257458838161388 to 15333082260212400841.
- A local es-toolkit 1.53.2-local copy changed sortBy to descending order. This controlled patch reversed the order of the namespace declarations and JS exports. SHA-256 prefixes changed from 8b2e84abba47ecbd to d166dcac59d02be0 for the types and from 58821373945161ac to db97e4131457f62e for the binding. This is a local patch, not a claim about a published release.
- Both changes left the old task hash at 802155491498427259 with the CLI node and 3318047111886217222 without it. Naming the CLI as an external dependency caught the es-toolkit change with the node, 4271547036751242299 to 10637877568812357185. Without it Nx reported "The externalDependency '@napi-rs/cli' for 'addon-a:napi-build' could not be found".

Use the npm node when the analyzed lockfile lists the CLI. Keep the runtime input and follow installed package versions from the crate even when the node exists. The crate can resolve a different copy. REQ-ARTIFACT-CACHE already covers post-processing tool versions. RISK-NAPI-TOOLING stays unchanged.

## After the fix

The same local probe changed the es-toolkit task hash from 13528480005849190894 to 3088545936605025538 with Nx's CLI node and from 4149270399286132190 to 14420533668076147897 without it. Both generated files changed as before. The semver override also changed the key in both configurations. The ordinary addon-a:build hash stayed constant across all four installs within each configuration.

## Summary of Changes

`napi-build` names the CLI in `externalDependencies` when the analyzed lockfile identifies its npm node. Its runtime input also hashes the installed dependency graph by version and resolution from the crate. It follows optional and peer dependencies, handles cycles and keeps checkout paths out of the key. Updated the cache guide. REQ-ARTIFACT-CACHE and RISK-NAPI-TOOLING need no contract change.

Both new hash tests failed on the old code. `pnpm nx test nx-rust --testPathPatterns=napi-build.spec.ts --skip-nx-cache --runInBand` passed all 19 tests after the fix. A separate check of the built script matched keys across two checkout paths with a symlink cycle and detected an added optional dependency.

Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. CI on the pull request covers the full unit and end-to-end suites.

After review, a pnpm override naming @napi-rs/cli@3 with no CLI package entry made Nx fail hashing with an external dependency lookup error. The check now reads only package entries. The crate-local CLI test exercises that override. Documented optional and peer dependency costs, the fallback when a version is missing and the limits of version-based detection. All 19 napi-build and 47 caching tests passed serially with the Nx hasher, along with build, lint, formatting, Mara schema and project validation, and zban checks.
