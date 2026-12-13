---
title: Check resolved build exclusions across linked roots and paths that reenter the repository
status: todo
type: bug
priority: deferred
discovered_from: nxr-2m21ya
created_at: 2026-12-13T18:19:31Z
---

With a symlink as the workspace root, Nx 24.0.6 NxCache.put and copyFilesFromCache restored `..config/target/debug/pa` when its absolute exclusion used the physical root. The same exclusion under the linked root suppressed the restore. buildOutputs treats the two spellings alike. NxCache.put rejected `../repo/..config/target` as outside the workspace while the physical repository was named repo. A directly configured output must first pass Nx token validation, so check which spellings can reach a task after interpolation.

- [ ] Reproduce both cases with resolved task outputs and compare Nx cache contents with collision checks and filesToKeep.
- [ ] Align the reachable cases with Nx. Keep ordinary paths starting with two dots inside the repository.

See ADR-STAGED-BUILDS and REQ-CACHE-OUTPUTS.
