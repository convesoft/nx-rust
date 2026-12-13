---
title: Check affected-test selection when another Nx process scans the workspace
status: done
type: task
tags:
  - spike
  - backlog
related:
  - nxr-k1ahsd
discovered_from: nxr-tfha8g
created_at: 2026-12-13T18:20:00Z
closed_at: 2026-12-13T19:30:05Z
---

Affected selection resets its in-process Nx context before each group. A concurrent Nx process can supply a file list that predates a new input. The build-input check reproduced this race, but a skipped test across processes remains unconfirmed.

- [x] Hold another Nx scan across a write to a declared input. Compare owners, glob matches and tests run with a fresh process in both standalone and batched affected runs.
- [x] Check a write between inspection and the Git change list. Include unchanged, ignored and missing-inspector controls.
- [x] If any affected tests are skipped, keep inspection fresh or run the full suite when ownership is uncertain. Verify through real Nx. Record a negative result if selection is already safe.

See REQ-SELECTION-SAFETY and GOAL-TRUSTED-CACHE.

## Reproduction on dc101c1

With Nx 24.0.6, Cargo 1.100.1 and nextest 0.9.152 on Linux arm64, both `nx run app:test --batch` and `--batch=false` skipped four tests. The compiled plugin ran with the daemon and task cache off in the affected-tests fixture. Git and nextest were real. The fixture replayed a cargo-affected report selecting no tests, listing the new file when inside the Cargo workspace.

A second Node process called Nx's workspace glob. A temporary closedir hook paused it after it listed the parent folder. A nonblocking lock attempt confirmed it held nx_files.lock. I wrote the file before the selector initialized its inspector and released the scanner 30 ms after inotify saw the selector open the lock. The other glob and the selector's glob both missed the file.

- For rust/crates/basics/generated.txt, the inspector found no owners and nextest ran no app tests. A fresh process matched the file, found app and runner and ran all four.
- For shared/new.txt declared by app's fileInputs glob, both runs found app and ran all four. The fresh glob matched. Nx reads includeIgnored inputs from disk even when the workspace list is stale.
- Writing either file during cargo affected status, after inspection and before Git, left the glob and owner list empty. Both runs skipped all four tests. The fresh runs matched the file and owners above.
- The same write to a Git-ignored shared/ignored.txt under the declaration also skipped all four. A fresh process found app despite no glob match and ran the full suite because Git ignored the input. With no change, no app tests ran. Removing HashPlanInspector from the fixture's Nx for selection ran all four.

## Verification with the fix

The six regressions in affected-runs.spec.ts failed before the fix with `app:test: no test of app is selected`. The test for the shared scan uses Nx's plugin worker archive from before runner:build writes the file. The other cases write declared inputs during status. All six now report `app:test: nextest ran 4 tests of app`.

I repeated the live lock experiment and status writes in both modes. The second inspection matched the fresh process for the crate file and the declared file. Unchanged still ran zero. The ignored file and missing inspector each ran all four. I also held a second scan across a status write until the post-Git inspection opened nx_files.lock. Its glob missed both visible inputs when tested separately. The inspector still found app for shared/new.txt and no owners for generated.txt. Each run reported uncertain ownership and ran all four. The ignored input still took the Git fallback.

Using only the second input list lost an ignored file removed during status. A separate deletion check skipped all four tests in both modes. Keeping both lists for the Git ignore check fixed both cases. The regression covers removal as well as creation.

The second inspection keeps the baseline checks before status and uses the installed Nx matcher. A changed path inside the workspace that Nx omits, including one it intentionally hides, can now cost a full group run. Checking the workspace list adds work when Git reports changes. This is not an atomic snapshot. A write after Git lists a path or a transient input absent from both inspections can still escape selection. The checks cover tasks Nx actually runs with task caching disabled.

## Summary of Changes

Under REQ-SELECTION-SAFETY and GOAL-TRUSTED-CACHE, affectedSelection now resets Nx and checks file ownership after Git lists changes. A changed workspace file on disk missing from the Nx list forces the full group. The ignored-input check covers both inspections. Updated ADR-AFFECTED-TESTS-WIDENING. ADR-PRIVATE-BUILD-SCAN and the build check stay unchanged.

On main 8d85fb7 with the fix, `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` passed separately for affected-runs.spec.ts (22), affected-selection.spec.ts (25) and build-input-check-listing.spec.ts (13). The last suite checks the private build scans. `berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. CI on the pull request covers the full unit and end-to-end suites because of the local memory limit.
