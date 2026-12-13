---
title: Consolidate the open backlog after the Mara migration
status: done
type: task
created_at: 2026-12-13T14:47:06Z
closed_at: 2026-12-13T14:53:00Z
---

Reduce the 86 open issues at c2805f1 to 37 outcomes. Preserve links to the original findings and keep validation separate from deferred work.

## Done when

- [x] Account for every original issue, including 28 cancellations and 21 absorbed issues.
- [x] Check current Mara references, merged acceptance criteria, release scope and both requested post-v1 drafts.
- [x] Run the repository checks and confirm only zban files changed.

## Summary of Changes

Reduced 86 open issues to 37. Cancelled 28 proposals and moved 21 reports into nine surviving issues. The archive retains the findings and reasons. Three tasks are ready, one tracks the 1.0 milestone and 33 remain drafts. The drafts include nxr-e0ztna and nxr-gy4agm.

Compared every original ID with the open list and archive. Verified the links for all 21 merges and checked every open Mara citation against the live items. Restored the validation criteria in nxr-pt464b from c48a27ef. The real-repository runs remain outstanding.

Only zban files changed. The following checks passed.

- `pnpm zban check`
- `pnpm mara --no-daemon schema validate` and `pnpm mara --no-daemon project validate` with zero errors and warnings
- `pnpm nx run-many -t build lint test` with eight cached tasks
- `pnpm nx format:check --all`

No plugin behavior changed, so the end-to-end suite was skipped.
