---
title: Keep Git maintenance out of fixture file snapshots
status: done
type: bug
discovered_from: nxr-tfha8g
created_at: 2026-12-13T19:03:43Z
closed_at: 2026-12-13T19:06:14Z
---

[CI on #119 at c3d2494](https://github.com/convesoft/nx-rust/actions/runs/49149183251/job/151192109278) failed in test/harness/workspace.ts:219. The snapshot at test/release-publish-dry-run.spec.ts:136 tried to read repo/.git/objects/maintenance.lock after Git removed it, before the plugin ran. The fixture should compare working files without depending on Git's private state.

## Done when

- [x] Reproduce the root Git metadata read deterministically and check that fixture files and nested repositories remain visible.
- [x] Exclude the root .git directory or gitfile before reading it and preserve errors elsewhere. Run the regression and dry-run release tests serially.
- [x] Run serial build and lint, formatting, Mara validation and zban check. CI on the PR covers the full unit and end-to-end suites.

## Summary of Changes

FixtureWorkspace.files skips the exact relative path `.git` before it opens a file or descends into a directory. Of its ten uses, six compare snapshots and four read manifests or nx.json. None needs Git's private data. Filtering after the read would still race, and ignoring ENOENT could hide missing workspace files.

- `pnpm nx test nx-rust --testPathPatterns=test/fixture-workspace.spec.ts --skip-nx-cache --runInBand` ran with CI=true, GITHUB_ACTIONS=true and agent variables unset. Before the fix a dangling maintenance.lock reproduced ENOENT at workspace.ts:219 and a root gitfile appeared in the snapshot. After the fix all six tests passed. A dangling lock outside .git still throws ENOENT. The snapshot includes .gitignore and rust/.git/HEAD.
- `pnpm nx test nx-rust --testPathPatterns=test/release-publish-dry-run.spec.ts --skip-nx-cache --runInBand` passed against the local registry.
- `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. CI on this PR covers the full unit and end-to-end suites.

REQ-NO-MANIFEST-WRITES and REQ-RELEASE are unchanged.
