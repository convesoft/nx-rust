---
title: Restore actionable deferred work to the ready queue
status: done
type: task
related:
  - nxr-4jbye4
created_at: 2026-12-13T15:31:59Z
closed_at: 2026-12-13T15:32:31Z
---

Use priority to defer work that has a concrete next step. Keep proposals, explicit holds and unresolved maintainer decisions in draft.

- [x] Review the 33 drafts and change only the status of actionable issues.
- [x] Verify the open IDs, priorities, blockers and ready list, then run repository checks.

## Summary of Changes

Restored 23 deferred issues to todo. A concrete experiment can start even when its result may require a decision later. Kept 10 drafts for proposals, explicit holds and decisions that need maintainer input.

Verified the same 37 open IDs, priorities and dependencies. Of 27 todo issues, 25 are ready. The release epic and nxr-2m21ya, blocked by nxr-aa287j, stay out of the ready list.

Passed `pnpm zban check`, both Mara validations, `pnpm nx run-many -t build lint test` (eight cached tasks), `pnpm nx format:check --all` and `git diff --check`. Only issue statuses changed in the existing files.
