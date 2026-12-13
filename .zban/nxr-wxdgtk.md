---
title: Avoid rejecting safe dotenv appends to RUSTFLAGS
status: draft
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-68gb24
created_at: 2026-12-13T20:27:49Z
---

A dotenv file that appends to RUSTFLAGS can be refused even when single and batched tasks agree. The check treats a reference to a variable still being checked as a possible source of an escaped dollar. That protects against the wrong cache hit in nxr-68gb24.

```dotenv
RUSTFLAGS=${RUSTFLAGS} -L $LIB_DIR
LIB_DIR=$PREFIX/lib
PREFIX=$ROOT
ROOT=/opt/app
```

With Nx 24.0.6 at ca7c5fc, both modes refuse this file in crates/indep/.env.test with or without RUSTFLAGS=-Dwarnings in the command environment. The diagnostic says `expands RUSTFLAGS (via RUSTFLAGS)`. Changing only `PREFIX=$ROOT` to `PREFIX=${ROOT}` works. In a private dotenv-equivalence probe the two modes then agreed for all three output modes and both command environments. The command override keeps precedence.

- [ ] Add the example and the braced control to the real Nx loader comparison. Include command overrides and the escaped-dollar example from nxr-655hz6.
- [ ] Check whether direct self-reference can be distinguished safely from a cycle through other definitions. Keep all three unsafe examples from nxr-68gb24 blocked before batch expansion. Keep long chains bounded.
- [ ] If a refusal remains necessary, identify which reference to brace without printing command values and verify the guidance.

See REQ-BATCHING and REQ-DIAGNOSTICS.
