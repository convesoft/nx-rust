---
title: Protect restored files when custom outputs use recursive globs, repeated stars or alternatives
status: todo
type: bug
discovered_from: nxr-42t5ab
created_at: 2026-12-13T18:39:43Z
---

Review of nxr-42t5ab reproduced overwrites outside the current candidate set. In the batch-builds fixture a build script writes plain or extra depending on the selected features. When Nx restores one build, the other still runs and replaces its file for these output pairs.

- `dist/*` and `dist/*pa*`
- `dist/**/*.d` and either `dist/a/b` or `dist/a/b/pa.*`
- `dist/*.{d,node}` and `dist/pa.*`

- [ ] Reproduce with real Nx writes and restores in both orders. Check exclusions, different profile directories and a command where every build hits.
- [ ] Prevent confirmed overwrites before Cargo runs. Compare candidate matching with a conservative refusal when an overlap cannot be ruled out. Check the cost on large output lists and document remaining limits.
- [ ] Preserve the Nx matcher for known files and keep test and bench restores restricted to cached owners.

See ADR-STAGED-BUILDS, REQ-CACHE-OUTPUTS and REQ-BATCHING.
