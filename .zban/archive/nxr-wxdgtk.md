---
title: Avoid rejecting safe dotenv appends to RUSTFLAGS
status: done
type: bug
priority: deferred
tags:
  - backlog
discovered_from: nxr-68gb24
created_at: 2026-12-13T20:27:49Z
closed_at: 2026-12-15T09:26:13Z
---

A dotenv file that appends to RUSTFLAGS can be refused even when single and batched tasks agree. The check treats a reference to a variable still being checked as a possible source of an escaped dollar. That protects against the wrong cache hit in nxr-68gb24.

```dotenv
RUSTFLAGS=${RUSTFLAGS} -L $LIB_DIR
LIB_DIR=$PREFIX/lib
PREFIX=$ROOT
ROOT=/opt/app
```

With Nx 24.0.6 at ca7c5fc, both modes refuse this file in crates/indep/.env.test with or without RUSTFLAGS=-Dwarnings in the command environment. The diagnostic says `expands RUSTFLAGS (via RUSTFLAGS)`. Changing only `PREFIX=$ROOT` to `PREFIX=${ROOT}` works. In a private dotenv-equivalence probe the two modes then agreed for all three output modes and both command environments. The command override keeps precedence.

- [x] Add the example and the braced control to the real Nx loader comparison. Include command overrides and the escaped-dollar example from nxr-655hz6.
- [x] Check whether direct self-reference can be distinguished safely from a cycle through other definitions. Keep all three unsafe examples from nxr-68gb24 blocked before batch expansion. Keep long chains bounded.
- [x] If a refusal remains necessary, identify which reference to brace without printing command values and verify the guidance.

See REQ-BATCHING and REQ-DIAGNOSTICS.

## Summary of Changes

Nx 24.0.6 treats a direct self-reference as already seen. The check used to revisit the same definition and mistake the cycle for an escaped dollar. Skip that visit only in the original definition with an absent or plain command value. Keep checking defaults, command values with dollars or trailing backslashes, and references through other definitions. The bounded walk still treats an open cycle as a possible escape. The reported example now passes without braces, so it needs no new diagnostic. The execution guide shows the example and command precedence. REQ-BATCHING and REQ-DIAGNOSTICS are unchanged.

At f9382c6 the real Nx loader comparison failed on `PREFIX=$ROOT` in all three output modes. The braced control passed. After the fix, `berth --exclusive pnpm nx test nx-rust --skip-nx-cache --runInBand --testPathPatterns='test/.*dotenv.*spec.ts'` passed all 63 tests under CI settings. Single and batch results agreed for the fixed examples and all 2,500 generated cases. The literal override from nxr-655hz6 produced `V=$ 1`. The 5,000-key cycle passed.

In a copy of batch-groups with the built plugin, `pnpm nx run indep:test --skip-nx-cache` passed with both `--batch=false` and `--batch=true`. Cargo received ` -L /opt/app/lib` when RUSTFLAGS was unset and `-Dwarnings` when set on the command. A separate probe counted zero calls to dotenv-expand in the batch layer for each unsafe case from nxr-68gb24 and one call for the safe control.

Passed `pnpm nx run-many -t build lint --parallel=1 --output-style=static`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`.

Integrated verification on Linux with Nx 24.0.6 and Cargo 1.100.1 passed. `pnpm nx run-many -t build lint test` passed 1,168 tests with 43 skipped. `pnpm nx e2e nx-rust-e2e` passed all 23 tests. Formatting, Mara schema and project validation, and zban checks passed.
