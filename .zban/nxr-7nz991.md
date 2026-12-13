---
title: Check resolved build exclusions across linked roots and paths that reenter the repository
status: in-progress
type: bug
priority: deferred
discovered_from: nxr-2m21ya
created_at: 2026-12-13T18:19:31Z
---

With a symlink as the workspace root, Nx 24.0.6 NxCache.put and copyFilesFromCache restored `..config/target/debug/pa` when its absolute exclusion used the physical root. The same exclusion under the linked root suppressed the restore. buildOutputs treats the two spellings alike. NxCache.put rejected `../repo/..config/target` as outside the workspace while the physical repository was named repo. A directly configured output must first pass Nx token validation, so check which spellings can reach a task after interpolation.

- [x] Reproduce both cases with resolved task outputs and compare Nx cache contents with collision checks and filesToKeep.
- [ ] Align the reachable cases with Nx. Keep ordinary paths starting with two dots inside the repository.

See ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.

## Reproduction

On 544187f with Nx 24.0.6, create a workspace named `repo` and a symlink named `linked` to it. Set `NX_WORKSPACE_ROOT_PATH` to the link for a linked workspace. Nx uses that spelling for both NxCache and the batch executor. A normal process started under the link gets the physical path from `process.cwd()`.

Use `createTaskGraph` with a cached build and an uncached peer that declares `{workspaceRoot}/..config/target/debug/pa`. Direct absolute exclusions and direct `../repo/..config/target` fail validation. The tokens `{options.path}` and `!{options.path}` pass. Their values reach `task.outputs`, including a leading slash or parent segment. A literal fallback in `{options.unset ?? ...}` works too.

Write `plain` to the binary. Record the task hash with TaskDetails, call NxCache.put with the resolved outputs and check the file under the cache entry's outputsPath. Delete the binary and call copyFilesFromCache. With `{workspaceRoot}/..config/target` and an absolute exclusion under `linked`, Nx neither stored nor restored the binary. The same exclusion under `repo` left the binary in the entry and restored `plain`. The latter also happened with the physical exclusion alone. In both cases the plugin missed the collision and kept no file.

With the physical workspace root, Nx rejected the resolved inclusion `../repo/..config/target` as outside the workspace. Both plugin checks already ignored it. The corresponding exclusion left the binary in the cache and on restore. Interpolating `{workspaceRoot}/../repo/..config/target` instead produces `repo/..config/target`, a different relative path.
