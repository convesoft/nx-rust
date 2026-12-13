---
title: Protect restored files when custom outputs use recursive globs, repeated stars or alternatives
status: done
type: bug
discovered_from: nxr-42t5ab
created_at: 2026-12-13T18:39:43Z
closed_at: 2026-12-13T19:15:10Z
---

Review of nxr-42t5ab reproduced overwrites outside the current candidate set. In the batch-builds fixture a build script writes plain or extra depending on the selected features. When Nx restores one build, the other still runs and replaces its file for these output pairs.

- `dist/*` and `dist/*pa*`
- `dist/**/*.d` and either `dist/a/b` or `dist/a/b/pa.*`
- `dist/*.{d,node}` and `dist/pa.*`

- [x] Reproduce with real Nx writes and restores in both orders. Check exclusions, different profile directories and a command where every build hits.
- [x] Prevent confirmed overwrites before Cargo runs. Compare candidate matching with a conservative refusal when an overlap cannot be ruled out. Check the cost on large output lists and document remaining limits.
- [x] Preserve the Nx matcher for known files and keep test and bench restores restricted to cached owners.

See ADR-STAGED-BUILDS, REQ-CACHE-OUTPUTS and REQ-BATCHING.

## Additional review findings

`dist/pa.?` and `dist/*.d` overwrite plain with extra in both cache orders. `dist/*/pa.?` and `dist/abc/*.d` also overwrite the restored file. The check also misses `dist/pa.[de]` and `dist/*.d`, `dist/?a.d` and `dist/p*.d`, and `dist/pa.?` and `dist/pa.[de]`.

## Reproduction

On 57eee84, Nx 24.0.6 restored `plain` after the fixture deleted the file. The build with all features then ran Cargo once, wrote `extra` and exited successfully. All nine pairs above did this in both orders. The stage suite failed on those nine pairs and passed the other 75 cases.

Refusing all patterns below the same folder caught the overwrites but also refused three of four disjoint controls. Comparing the fixed parts of aligned segments kept all four controls. A separate comparison with Nx exposed alternatives that span folders, such as `dist/{x,y/z}/pa.d` and `dist/x/*.d`. Stopping alignment there covered the shared file.

## Scaling

Timed `sharedBuildFolders` for one running build and one peer on Node 26.15.0. Each declared `dist/<profile>/<index>/*.d` for consecutive indices, with debug on one side and release on the other. Five alternating runs per size used the same inputs and Nx matcher. No disjoint pair failed. Adding `dist/debug/0/pa.*` to the peer triggered a refusal on both versions.

| Globs per build | #121 median and range, ms | New median and range, ms |
| --- | --- | --- |
| 100 | 27.75 (25.65 to 42.86) | 1.95 (1.68 to 3.13) |
| 1000 | 2545.52 (2498.83 to 2737.31) | 51.18 (40.47 to 55.31) |

At 1000 globs, counters in a separate run recorded one million pairs on both versions. #121 generated two million candidate paths. The new check compared two segments per pair and generated no paths. The pair count remains quadratic for equal lists. Possible overlaps can also require scanning the exclusions. These timings cover the check alone, without Nx startup or Cargo.

## Exclusion control

With `dist/pa.?` cached, the feature build declared `dist/*.d` and `!dist/pa.?`. Its build script wrote `pb.d`. Nx restored `plain` in `pa.d` and the one Cargo build wrote `extra` in `pb.d`. After both files were deleted, the next command restored both values with two local hits and no Cargo build calls.

The kept-files suite caught a false refusal for `rust/**` with `!rust/target/deb*/`. A trailing `**` or `**/*` covers the same descendants as a final `*` because Nx includes the children of matched folders. The check now respects Nx's result for a literal in that subtree. All 25 kept-files cases passed, including cached ownership for test and bench.

## Summary of Changes

Updated ADR-STAGED-BUILDS. The collision check keeps Nx's matcher for known files and compares custom output declarations without guessing filenames. It refuses a possible overlap before Cargo runs unless an exclusion covers it. It can refuse disjoint patterns when fixed segments and exclusions do not settle the match. If all builds hit the cache, no executor runs to prevent conflicting restores.

All 18 replays of the nine pairs preserved `plain` and refused the running peer with zero Cargo build calls. The disjoint profile and exclusion controls passed. Two cache hits restored the executable without invoking Cargo. These checks cover REQ-CACHE-OUTPUTS and REQ-BATCHING. The linked-root cases remain in nxr-7nz991.

Under CI settings, serial `berth pnpm nx test nx-rust --testPathPatterns=test/<file>.spec.ts --skip-nx-cache --runInBand` runs passed for stage (87), kept-files (25) and batch-builds (48). Passed `pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Pull request CI covers the full unit and end-to-end suites.

Review found two more overlaps on 8832924. Nested braces can span folders even when the last inner group looks closed. Nx 24.0.6 stores descendants of `dist/abc/x.d` for `dist/abc/!(x.d)`. With `getFilesForOutputsBatch`, adding `!dist/!(pa.d)/*` to `dist/!(pa.d)` and `!dist/pa.[de]/*` put files under `dist/pa.d` back in the result. The check stops comparing segments at an open group or a negated group. It disregards the exclusions of a list with a negated group in an exclusion. This can refuse disjoint patterns.

Before the fix, five new stage cases failed and four new Nx runs replaced `plain` with `extra`. Each pair swaps which pattern belongs to the cached plain build. After the fix all four kept `plain` with no Cargo build calls. Serial uncached CI-environment runs passed stage (92), kept-files (25) and batch-builds (52). Build, lint, formatting, Mara schema and project validation and zban passed. The earlier timings describe the first implementation. Independent review also found a speedup, with different absolute timings.

On b603b8b a cached build declaring `rust/target/debug` with `!rust/target/debug/!(pa)` restored `pa` but the running peer overwrote it with `extra`. Nx 24.0.6 stores the file even though matching the whole list with matchGlobPaths rejects it. For known files the check now matches those exclusions as a separate set, shared with filesToKeep. The control with `!(pb)` excludes `pa`. The custom pattern check also stops aligning optional groups and unmatched delimiters.

Four stage rows, the kept-file comparison and the real build replay failed before this change. The replay now leaves `plain` in place with zero Cargo build calls. In two generated samples of 9,000 pairs (seeds 37 and 482), the check caught all 3,998 and 3,449 overlaps found by expandOutputs and getFilesForOutputsBatch on four finite trees. It also refused 3,969 and 3,897 pairs with no shared file on those trees. These samples stress unusual syntax and do not estimate user frequency. Serial CI-environment stage (96), kept-files (25) and batch-builds (53) passed. Build, lint, formatting, Mara schema and project validation, and zban passed.

On e0be74d, `rust/target/!(debug)` with `!rust/target/debu[gh]/*` and `!rust/target/!(debug)/*` restored `plain` but let the other build replace it with `extra`. Nx matches the file itself even though appending `/**` to the group in the same pattern set drops it. The check now tests parent paths separately. It also stops aligning a group when an escape or character class could hide a closing delimiter.

Two stage cases, the kept-file test and the binary replay failed before this change. Both negated-group replays now preserve `plain` with no Cargo build calls. Compared the matcher with Nx 24.0.6 getFilesForOutputsBatch on a nine-file tree across 34,958 output lists together and 140,182 lists one file at a time. Both samples agreed for every file. They cover negated groups with up to two inclusions and two exclusions and do not prove all glob syntax. Serial runs passed stage (98), kept-files (25) and batch-builds (54), build and lint, formatting, both Mara validations and zban. CI on e0be74d failed only the Clippy and rustfmt link cases addressed in #136.

Merged main at 57091b6 for #136 and used #137’s expectStatus in the two-hit control. The merged tree passed all 21 Clippy and 14 rustfmt tests, including the two failures from CI. Staging (98), kept-files (25) and four targeted batch-builds cases passed, as did serial build and lint, formatting, Mara schema and project validation, and zban. Full unit and end-to-end runs remain with PR CI.
