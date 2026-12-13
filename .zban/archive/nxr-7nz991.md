---
title: Check resolved build exclusions across linked roots and paths that reenter the repository
status: done
type: bug
priority: deferred
discovered_from: nxr-2m21ya
created_at: 2026-12-13T18:19:31Z
closed_at: 2026-12-13T23:38:32Z
---

With a symlink as the workspace root, Nx 24.0.6 NxCache.put and copyFilesFromCache restored `..config/target/debug/pa` when its absolute exclusion used the physical root. The same exclusion under the linked root suppressed the restore. buildOutputs treats the two spellings alike. NxCache.put rejected `../repo/..config/target` as outside the workspace while the physical repository was named repo. A directly configured output must first pass Nx token validation, so check which spellings can reach a task after interpolation.

- [x] Reproduce both cases with resolved task outputs and compare Nx cache contents with collision checks and filesToKeep.
- [x] Align the reachable cases with Nx. Keep ordinary paths starting with two dots inside the repository.

See ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.

## Reproduction

On 544187f with Nx 24.0.6, create a workspace named `repo` and a symlink named `linked` to it. Set `NX_WORKSPACE_ROOT_PATH` to the link for a linked workspace. Nx uses that spelling for both NxCache and the batch executor. A normal process started under the link gets the physical path from `process.cwd()`.

Use `createTaskGraph` with a cached build and an uncached peer that declares `{workspaceRoot}/..config/target/debug/pa`. Direct absolute exclusions and direct `../repo/..config/target` fail validation. The tokens `{options.path}` and `!{options.path}` pass. Their values reach `task.outputs`, including a leading slash or parent segment. A literal fallback in `{options.unset ?? ...}` works too.

Write `plain` to the binary. Record the task hash with TaskDetails, call NxCache.put with the resolved outputs and check the file under the cache entry's outputsPath. Delete the binary and call copyFilesFromCache. With `{workspaceRoot}/..config/target` and an absolute exclusion under `linked`, Nx neither stored nor restored the binary. The same exclusion under `repo` left the binary in the entry and restored `plain`. The latter also happened with the physical exclusion alone. In both cases the plugin missed the collision and kept no file.

With the physical workspace root, Nx rejected the resolved inclusion `../repo/..config/target` as outside the workspace. Both plugin checks already ignored it. The corresponding exclusion left the binary in the cache and on restore. Interpolating `{workspaceRoot}/../repo/..config/target` instead produces `repo/..config/target`, a different relative path.

## Summary of Changes

`buildOutputs` now applies absolute exclusions under the workspace root as Nx wrote it. Resolving the root through a symlink hid a file that Nx restored. Positive declarations still protect both spellings because Cargo can write through either, even when Nx rejects an absolute inclusion under the other root. The plugin also keeps the existing distinction between `..` and `..config`.

In a workspace called `repo`, Nx resolves `!{workspaceRoot}/../repo/{options.path}` to `!repo/..config/target/debug/pa` for the binary above. That literal matches the end of the absolute file name in `repo` but misses it in `linked`. The plugin used to refuse both builds and keep the file in both workspaces. It now checks both meanings of a literal that starts with the written workspace name unless an exclusion contains a negated group. The regression also checks that a negated group can put the file back. No glob rules changed.

Both regressions failed before the fix. For the physical exclusion under the linked workspace, the trace changed from `refused 0 kept 0 stored 1 restored 1` to `refused 1 kept 1 stored 1 restored 1`. For the relative exclusion above under the physical workspace it changed from `refused 1 kept 1 stored 0 restored 0` to `refused 0 kept 0 stored 0 restored 0`. The final Nx 24.0.6 replay agreed on all 44 successful round trips across the two roots, including repeated resolved paths. Nx rejected four direct declarations in validation and twelve positive outputs outside the workspace at storage. The checks cover ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.

Passed serial `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` for `kept-files.spec.ts` and `stage.spec.ts`. Also passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites because of local memory limits.

Review found that adding a second literal exclusion could hide a file that a negated group puts back. With `!repo/..config/target/debug/pa` and `!repo/..config/target/debug/!(pa)`, Nx 24.0.6 restored `plain` over `extra`. The plugin now leaves the exclusions as written when any exclusion contains a negated group. The linked-root test failed on 45811c5 and passed after the change, including the shorter `!debug/!(pa)` form and the linked name. All 25 kept-files tests and 98 stage tests passed, along with build, lint and formatting.

Twelve additional NxCache.put and copyFilesFromCache probes compared the compiled matcher with restored bytes under both root spellings. In each workspace the literal alone excluded the file, and both forms of the group above restored it and kept it protected. With `!(pb)` the check can conservatively protect a file Nx excludes. The pre-existing miss with a root-relative literal and a suffix-only group remains in nxr-cm3agm.
