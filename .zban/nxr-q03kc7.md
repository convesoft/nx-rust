---
title: Explain when a cache hit can replay an outdated warning
status: todo
type: task
created_at: 2026-11-22T18:25:41Z
---

The general advice in caching.mara.md and setup.mara.md implies every warning enters a key. The Cargo and rustfmt examples describe exceptions.

- [ ] Correct both passages and link to the exceptions. Contrast an external path that changes a key with configuration Nx cannot hash. Verify the examples in `warnings.spec.ts` and `rustfmt-config.spec.ts`.
- [ ] Explain when warnings appear or disappear with the daemon and when a hit can replay an earlier warning.
- [ ] Check the other guides, `PLUGIN.md` and the package README for the same claim. Keep the change to guidance. Flag any contract conflict for review.

See `REQ-DIAGNOSTICS`, `GOAL-TRUSTED-CACHE`.
