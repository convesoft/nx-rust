---
title: Use the same build outputs for collision checks and test restores
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
related:
  - nxr-jsd437
discovered_from: nxr-e2z8sz
created_at: 2026-11-21T18:45:16Z
closed_at: 2026-12-13T17:11:14Z
---

The same-folder refusal and test-batch restoration interpret resolved outputs differently. Two builds can share an exclusion without sharing a file, or name the same output in different ways.

- [x] Test both callers with exclusions, trailing separators, the repository root, absolute paths inside it and Nx globs. Verify disjoint builds still run.
- [x] Decide whether an uncached writer participates in the refusal. Record the decision and cover it in both callers.
- [x] For identical directory outputs, report that directory. For inferred files, keep reporting the profile folder. Check both messages.

See `ADR-STAGED-BUILDS`, `REQ-BATCHING`, `REQ-DIAGNOSTICS`.

## Summary of Changes

Build collision checks and test or bench restoration now share one reading of resolved Nx outputs. The old check compared strings, so a shared exclusion blocked independent profiles, a glob could miss a literal file, and two identical directory outputs named their parent. The check now tests concrete artifact paths from Cargo metadata and literal outputs before the files exist. A matcher failure stops the affected tasks.

ADR-STAGED-BUILDS records why the refusal includes uncached writers with outputs. Nx 24.0.6 resolved the same outputs with either cache setting. In the Cargo fixture, the cached build printed `plain` and the uncached build replaced it with `extra` when run alone. In one command Nx restored `plain` and the plugin refused the writer before Cargo ran. Only cached owners supply files to put back. The native Nx cache also stored all nonexcluded files for an exclusion-only list. The existing conservative rule for the repository root remains. Path containment changes belong to nxr-2m21ya.

The stage and kept-files regressions failed before the fix. Serial `pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand` runs passed under CI settings for stage.spec.ts (48), kept-files.spec.ts (20), batch-builds.spec.ts (24) and test-after-build.spec.ts (12). The fixtures confirm that debug and release builds sharing only an exclusion both run, and that test batches restore the executable read by a downstream cached task. These checks cover REQ-BATCHING and REQ-DIAGNOSTICS.

Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

The first recheck confirmed six regression cases failed on the original PR code and passed after the fix. Both builds now stop when they share a profile but exclude its binary, declare identical globs or declare a glob under a peer's output directory. Excluding the entire shared subtree still permits disjoint builds. All four targeted suites passed again after the fix.

A second check reproduced three missed collisions with exclusion-only output lists, three false refusals for excluded subtrees and a diagnostic that printed a glob as a folder. The declaration check now includes Nx's implicit `**` for exclusion-only lists. All 104 targeted tests passed. Intersections between different custom globs outside the known files remain separate in nxr-42t5ab.
