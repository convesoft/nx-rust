---
title: Prevent cache hits from skipping a release upload
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-m8evx2
created_at: 2026-11-15T17:06:06Z
closed_at: 2026-12-13T16:45:34Z
---

A crate can override `nx-release-publish` with `cache: true` in `project.json`. After one publish, a run against another default registry can report success without uploading. A cache hit bypasses executor checks.

- [x] Reproduce with two local registries. Verify the inferred target stays uncached.
- [x] Reject the override before lookup or upload, including a previously populated cache. Explain how to remove the override. Cover batched and individual publishing.

See `REQ-RELEASE`, `GOAL-TRUSTED-CACHE`.

## Summary of Changes

Graph creation checks the merged Rust publish target after the targetDefaults check. It rejects caching and names the project, target and settings to remove. A check in either executor would run too late because Nx resolves cache hits before dispatch. Updated REQ-RELEASE and the release guide in support of GOAL-TRUSTED-CACHE.

Before the fix, switching the default local registry reused a successful result in both batch modes. The second registry received no upload. The regression seeds a real Nx cache entry with inference alone and confirms the hit. With the full plugin, both modes now fail before any Cargo registry call, with and without a populated cache. The unmodified target uploads to both local registries. A replacement executor keeps its own cache setting.

Passed locally with `pnpm nx test nx-rust --testPathPatterns=<file>` run serially for release-cache.spec.ts (7), release-publish.spec.ts (10) and target-defaults.spec.ts (118). The new suite had 5 failures before the fix. Also passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

After review, the diagnostic names the crate or workspace table and manifest when Cargo metadata enables caching. For other overrides it points to project files and explains how to change another plugin’s configuration in nx.json. All three new diagnostic assertions failed on the previous wording. All nine release-cache tests passed after the change. The guard runs during graph creation. Forcing reuse of a stale pre-upgrade graph with NX_FORCE_REUSE_CACHED_GRAPH=true skips that step.
