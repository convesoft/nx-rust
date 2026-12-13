---
title: Keep Git maintenance out of fixture file snapshots
status: in-progress
type: bug
discovered_from: nxr-tfha8g
created_at: 2026-12-13T19:03:43Z
---

[CI on #119 at c3d2494](https://github.com/convesoft/nx-rust/actions/runs/49149183251/job/151192109278) failed in test/harness/workspace.ts:219. The snapshot at test/release-publish-dry-run.spec.ts:136 tried to read repo/.git/objects/maintenance.lock after Git removed it, before the plugin ran. The fixture should compare working files without depending on Git's private state.

## Done when

- [ ] Reproduce the root Git metadata read deterministically and check that fixture files and nested repositories remain visible.
- [ ] Exclude the root .git directory or gitfile before reading it and preserve errors elsewhere. Run the regression and dry-run release tests serially.
- [ ] Run serial build and lint, formatting, Mara validation and zban check. CI on the PR covers the full unit and end-to-end suites.
