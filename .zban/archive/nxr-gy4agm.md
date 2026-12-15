---
title: After 1.0, compare npm distribution for Rust binaries and addons
status: cancelled
type: feature
priority: deferred
tags:
  - deferred
  - backlog
created_at: 2026-11-22T12:05:52Z
closed_at: 2026-12-15T09:19:47Z
---

Start only when the maintainer asks. Wait until zban and Mara both use the flow in production. Compare zban’s static CLI and CommonJS shim with Mara’s CLI, native addon, wasm and JS/TS entry points. The maintainer deferred this work beyond 1.0.

- [ ] Identify common packing steps for platform manifests, OS, CPU, libc, binaries, licenses, Cargo versions and dispatcher packages with exact optional dependencies. Preserve custom files and entry points.
- [ ] Evaluate resumable OIDC publishing of packed tarballs. Check inventory, skip identical published checksums, publish platform packages with public access, provenance and the requested tag, wait for visibility and publish the dispatcher last. Plan a Verdaccio test.
- [ ] Keep the cross-platform build matrix and artifact transfers in CI. Compare generators, executors and Nx release integration for packing and publishing.
- [ ] Seek maintainer approval for a draft requirement and scope decision before implementation. Split agreed work into issues under a 1.1 milestone.

See `ADR-V1-SCOPE`, `ADR-SINGLE-MACHINE`, `REQ-RELEASE`, `REQ-ARTIFACT-TARGETS`.

## Reasons for Cancelling

The maintainer chose to cancel optional work. ADR-V1-SCOPE excludes npm publishing. Keep the existing Cargo release flow under REQ-RELEASE. No packaging or publishing changes are planned.
