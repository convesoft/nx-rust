---
title: Restore the cache contract for external Cargo and rustfmt settings
status: todo
type: task
related:
  - nxr-rpcfg4
  - nxr-8akbay
discovered_from: nxr-q03kc7
created_at: 2026-12-13T16:12:11Z
---

The maintainer chose to warn about external Cargo and per-user rustfmt configuration without hashing those files. See nxr-rpcfg4 and RISK-HOST-ENVIRONMENT in nx-rust/docs/decisions.mara.md at c2805f1. After the four-type migration, REQ-INPUT-FILES covers applicable tool configuration broadly and RISK-HOST-ENVIRONMENT no longer names either exception.

- [ ] Reconcile REQ-INPUT-FILES and RISK-HOST-ENVIRONMENT with the recorded decision and GOAL-TRUSTED-CACHE. Distinguish the file and warning from derived inputs such as a redirected dependency.
- [ ] Check the Cargo home and per-user rustfmt examples against warnings.spec.ts and rustfmt-config.spec.ts. Verify which settings leave a key unchanged and when a hit can replay an earlier result.
- [ ] Check the revised links in Mara's enforcement map and validate the project. Leave the warning changes in nxr-8akbay separate.
