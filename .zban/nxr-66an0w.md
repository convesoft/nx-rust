---
title: Review the seven decisions shipped in 1.0.0-rc.2
status: draft
type: task
tags:
  - maintainer
created_at: 2026-11-22T10:39:56Z
---

The tag at 3e7964d records the release. Ask the maintainer to confirm or revise each choice and record the answers here. The original issue at 9080a93 gives the detailed alternatives.

- [ ] nxr-6rfafh bundled `PLUGIN.md` and the guides. Reversal removes the docs asset and revises the bundling decision.
- [ ] nxr-tjxcvx applies warning policy to all JSON compiler warnings from the shared command, including uncoded warnings. Unknown Cargo versions honor the setting as on 1.97+. Finer attribution would need the evidence discussed in nxr-hwkc7z.
- [ ] nxr-rpcfg4 keys both possible Clippy files at each candidate location and checks rustfmt per target source. The narrower warning would cover only user files.
- [ ] nxr-k5y74e introduced `test` as a separate invocation, skipping nextest doctests and recording no affected subset. Renaming it to `testTarget` now breaks compatibility.
- [ ] nxr-k5y74e also restores binaries for explicitly selectable integration targets marked `test = false`. Reversal changes `testReplacesExecutables`.
- [ ] nxr-w1qhmx reports denied warnings only from Cargo output and names compiled crates without claiming completeness. The fallback is a generic failure.
- [ ] nxr-gb7nbn recommends a checkout-specific runtime input wherever checkouts share cache entries. Revise the guidance if path remapping or cache isolation proves sufficient.

See `ADR-BUNDLED-DOCS`, `REQ-BATCHING`, `REQ-INPUT-FILES`, `REQ-DOCTESTS`, `ADR-TEST-AFTER-BUILD`, `REQ-CACHE-OUTPUTS`.
