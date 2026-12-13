---
title: Check graph failures for invalid or duplicate members in an excluded consumer's dependency workspace
status: draft
type: bug
discovered_from: nxr-0wwh04
created_at: 2026-12-13T19:34:12Z
---

Review of #132 found that graph creation fails at 0d8ad01 and dc101c1 when only an excluded lib uses a path dependency parser and parser's own workspace has invalid TOML in a member or two packages with the same name. The consuming workspace passes `cargo check --offline --workspace`. Graph creation succeeded before #122 at 20364e1.

- [ ] Reproduce both failures and compare them with the missing member case in nxr-0wwh04.
- [ ] Decide which errors should stop discovery under REQ-DIAGNOSTICS. Check visible consumers and protect all affected keys under REQ-INPUT-FILES if discovery continues.
