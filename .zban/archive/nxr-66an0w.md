---
title: Review the seven decisions shipped in 1.0.0-rc.2
status: done
type: task
tags:
  - maintainer
created_at: 2026-11-22T10:39:56Z
closed_at: 2026-12-15T09:20:31Z
---

The tag at 3e7964d records the release. Ask the maintainer to confirm or revise each choice and record the answers here. The original issue at c2805f1 gives the detailed alternatives.

- [x] nxr-6rfafh bundled `PLUGIN.md` and the guides. Reversal removes the docs asset and revises the bundling decision.
- [x] nxr-tjxcvx applies warning policy to all JSON compiler warnings from the shared command, including uncoded warnings. Unknown Cargo versions honor the setting as on 1.97+. Finer attribution would need the evidence discussed in nxr-hwkc7z.
- [x] nxr-rpcfg4 keys both possible Clippy files at each candidate location and checks rustfmt per target source. The narrower warning would cover only user files.
- [x] nxr-k5y74e introduced `test` as a separate invocation, skipping nextest doctests and recording no affected subset. Renaming it to `testTarget` now breaks compatibility.
- [x] nxr-k5y74e also restores binaries for explicitly selectable integration targets marked `test = false`. Reversal changes `testReplacesExecutables`.
- [x] nxr-w1qhmx reports denied warnings only from Cargo output and names compiled crates without claiming completeness. The fallback is a generic failure.
- [x] nxr-gb7nbn recommends a checkout-specific runtime input wherever checkouts share cache entries. Revise the guidance if path remapping or cache isolation proves sufficient.

See `ADR-BUNDLED-DOCS`, `REQ-BATCHING`, `REQ-INPUT-FILES`, `REQ-DOCTESTS`, `ADR-TEST-AFTER-BUILD`, `REQ-CACHE-OUTPUTS`.

## Summary of Changes

The maintainer confirmed all seven choices as shipped in 1.0.0-rc.2. Keep the bundled guides, shared warning policy, Clippy and rustfmt inputs, `test` selector, executable restoration for `test = false`, Cargo diagnostics, and checkout-specific cache guidance. Checked the release tag at 3e7964d and reviewed the six cited Mara contracts. No product change was requested.
