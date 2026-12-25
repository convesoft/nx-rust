---
title: Update the lean Mara template to 0.4.1-rc.3
status: done
type: task
created_at: 2026-12-25T14:44:08Z
closed_at: 2026-12-25T14:53:47Z
---

The project's `.mara/` files match the lean template of Mara 0.4.0. Mara 0.4.1-rc.3 adds views for changed paths, test results and lost verification.

## Tasks

- [x] Pin `@convesoft/mara` 0.4.1-rc.3
- [x] Merge the template's rules and config entries, keeping this repository's document and code globs

## Done when

- [x] Schema and project validation report no errors
- [x] The new views and queries run on this repository

## Summary of Changes

- Pinned `@convesoft/mara` 0.4.1-rc.3 and refreshed the lockfile.
- Took `grounding.dl`, `changes.dl` and `results.dl` from the 0.4.1-rc.3 lean template and merged its config entries. `schema.toml` and `invariants.dl` already matched.
- With the TypeScript grammar, Mara finds 760 tests in source, so `test-changes` can compare them. The result views and `tests-passed` still lack evidence: Mara has no reader for Jest reports.
- Checks: Mara schema and project validation, every new view and query, `nx run-many -t build lint test`, `nx format:check --all` and `zban check`.

Later in the same change: `mara code add` pinned the `typescript`, `javascript` and `yaml` grammars. The code language `ci` is now `yaml`, because a grammar pin needs the catalog's name. CI fetches the grammars before validation.

Checked with an empty grammar cache: validation fails with `unavailable-grammar`, and passes after the three `mara code add` commands that CI now runs. The CI step itself has not run yet. Of 224 `verifies` links in the result view, 102 read `not_a_test`, because their marker is above a `describe`, at the top of a file or in `verify.cjs`.
