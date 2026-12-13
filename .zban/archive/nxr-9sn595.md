---
title: Restore the cache contract for external Cargo and rustfmt settings
status: done
type: task
related:
  - nxr-rpcfg4
  - nxr-8akbay
discovered_from: nxr-q03kc7
created_at: 2026-12-13T16:12:11Z
closed_at: 2026-12-13T16:43:50Z
---

The maintainer chose to warn about external Cargo and per-user rustfmt configuration without hashing those files. See nxr-rpcfg4 and RISK-HOST-ENVIRONMENT in nx-rust/docs/decisions.mara.md at c2805f1. After the four-type migration, REQ-INPUT-FILES covers applicable tool configuration broadly and RISK-HOST-ENVIRONMENT no longer names either exception.

- [x] Reconcile REQ-INPUT-FILES and RISK-HOST-ENVIRONMENT with the recorded decision and GOAL-TRUSTED-CACHE. Distinguish the file and warning from derived inputs such as a redirected dependency.
- [x] Check the Cargo home and per-user rustfmt examples against warnings.spec.ts and rustfmt-config.spec.ts. Verify which settings leave a key unchanged and when a hit can replay an earlier result.
- [x] Check the revised links in Mara's enforcement map and validate the project. Leave the warning changes in nxr-8akbay separate.

## Summary of Changes

Restored the decision in nxr-rpcfg4 and c2805f1 to REQ-INPUT-FILES and RISK-HOST-ENVIRONMENT. Linked the operational risk to REQ-INPUT-FILES and GOAL-TRUSTED-CACHE. Kept the existing toolchain link. No runtime changes. The warning changes remain in nxr-8akbay.

Cargo home `build.rustflags` and per-user rustfmt `tab_spaces` triggered warnings without changing the tested keys. A Cargo home `[patch]` changed `api:check` through the new dependency. Unaffected crates kept their keys. An ignored Cargo `[env]` edit reproduced a cached build until `nx reset`. A hit can restore an earlier result and its warning output.

Passed `pnpm nx test nx-rust --testPathPatterns=test/<file> --skip-nx-cache --runInBand` separately under CI settings for `warnings.spec.ts` (33 tests) and `rustfmt-config.spec.ts` (5). Passed `pnpm nx run-many -t build lint`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check`. Checked the Markdown links and Mara grounding. After review, clarified that the risk also covers ignored Cargo settings and rustfmt files above the repository. Linked four existing tests to REQ-INPUT-FILES. The enforcement map now shows five verifying links for that requirement. Pull request CI covers the full unit and end-to-end suites.
