---
title: Check Cargo output readers with forced color and hyperlinks
status: todo
type: bug
priority: high
discovered_from: nxr-h52ghk
created_at: 2026-11-22T16:50:03Z
---

Four readers inspect raw output. Run each with real tools, comparing `CARGO_TERM_COLOR=always` and terminal hyperlinks with plain output. Record the observed differences here.

- [ ] Check registry detection, lookup, verification and upload attribution in `publish-cargo.ts`. Use the local registry for dry runs and uploads.
- [ ] Check the tolerated path dependency error in `discovery.ts`, `cargo tree` depth and suffixes in `napi-build.ts`, and the nextest listing error tail in `group-run.ts`.
- [ ] For each confirmed failure, normalize the parsed lines or disable color for private output. Preserve user-facing output and add a real-tool regression test.

See `REQ-RELEASE`, `REQ-DEPENDENCY-EDGES`, `REQ-ARTIFACT-TARGETS`, `REQ-AFFECTED-TESTS`.
