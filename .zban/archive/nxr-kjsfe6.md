---
title: Check Cargo output readers with forced color and hyperlinks
status: done
type: bug
priority: high
discovered_from: nxr-h52ghk
created_at: 2026-11-22T16:50:03Z
closed_at: 2026-12-13T16:07:28Z
---

Four readers inspect raw output. Run each with real tools, comparing `CARGO_TERM_COLOR=always` and terminal hyperlinks with plain output. Record the observed differences here.

- [x] Check registry detection, lookup, verification and upload attribution in `publish-cargo.ts`. Use the local registry for dry runs and uploads.
- [x] Check the tolerated path dependency error in `discovery.ts`, `cargo tree` depth and suffixes in `napi-build.ts`, and the nextest listing error tail in `group-run.ts`.
- [x] For each confirmed failure, normalize the parsed lines or disable color for private output. Preserve user-facing output and add a real-tool regression test.

See `REQ-RELEASE`, `REQ-DEPENDENCY-EDGES`, `REQ-ARTIFACT-TARGETS`, `REQ-AFFECTED-TESTS`.

## Summary of Changes

Compared plain output with `CARGO_TERM_COLOR=always` and `CARGO_TERM_HYPERLINKS=true` on Cargo 1.100.1. The three readers that failed now use `plainLine` for matching. Tasks keep Cargo's original output.

- REQ-RELEASE. Against the local sparse registry, color hid `Updating`, `version:` and the publish status labels. Cargo linked the profile on the `Finished` line. The probe returned no registry, missing and found versions both came back unestablished, and the reader credited neither of two successful uploads. Both modes now identify the registry, distinguish missing from found, and credit both crates. Nx also credits the first verified crate when the second fails, keeps color in the upload log and skips existing versions on retry.
- REQ-DEPENDENCY-EDGES and REQ-DIAGNOSTICS. Color around `error` made graph creation fail for a path dependency whose workspace root was missing or lacked a workspace table. Both cases now warn and continue. The workspace membership message matched in both modes.
- REQ-ARTIFACT-TARGETS. Depth and `(proc-macro)` stayed plain. Color around `(*)` made a repeated dependency look like a different crate. The second addon's declarations lost `coreFn` before the fix. Both addons now include it.
- REQ-AFFECTED-TESTS and REQ-TEST-RUNNER. Used the CI checksum for nextest 0.9.152 in private scratch. A failing test broke its fixture manifest before the group listed tests. In both modes the run exited 100, the list exited 102, and both tasks failed. The last three stderr lines retained the manifest and command errors, including the requested color. This diagnostic needs no change.

Passed `pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache` separately for `release-registries.spec.ts`, `release-publish.spec.ts`, `discovery.spec.ts`, `napi-build.spec.ts`, `publish-output.spec.ts` and `nextest-runs.spec.ts` (90 tests). Also passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. CI on the pull request covers the full unit and end-to-end suites.
