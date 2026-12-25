---
title: Take a change to comments of the root manifest out of the coverage selection
status: done
type: feature
discovered_from: nxr-nnsh7d
created_at: 2026-12-25T07:14:34Z
closed_at: 2026-12-25T07:21:24Z
---

Goal: a committed change to comments or layout in the workspace's virtual root `Cargo.toml` makes neither affected runs take whole crates nor `coverage-baseline` collect everything.

The maintainer asked for this on 2026-12-25 if it is cheap. It is: compare the parsed TOML of the manifest at each collection with the current one.

Limit found in cargo-affected's source: its fingerprint hashes the text of every manifest without the `metadata` tables. A comment elsewhere changes the fingerprint, and the baseline is then unusable whatever the plugin does. The change helps for comments and layout in and directly above `metadata` tables, which make up most of convesoft/mara's root manifest.

- [x] The decision and `REQ-SELECTION-SAFETY` name the exception
- [x] The test runs and the check of the baseline share the comparison
- [x] A manifest of a package, one that `fileInputs` declares, one that does not parse and one whose values changed still widen
- [x] A test with the real cargo-affected covers a comment and a changed value

## Summary of Changes

- `manifest-comments.ts` takes the root manifest out of the changed files where its parsed values equal those at every collection. The test runs compare the working tree, and the check of the baseline compares `HEAD`.
- It stays in for a manifest that is also a package, that `fileInputs` declares, or that git or the parser cannot read.
- Accepted: a test that reads the text of the root manifest without declaring it in `fileInputs` no longer runs for a comment. ADR-MANIFEST-COMMENTS and the testing page say so.
- Checks: unit suite with cargo-affected 0.4.1 (1258 passed, 10 skipped), `affected-coverage.spec.ts` with c21ef98 (14 passed), end-to-end suite (23 passed), build, lint, format, Mara and zban checks.
- In convesoft/mara's history the comparison finds 339b587c, the commit of the first report, to change comments only, and no other of the last 25 commits that touched the root manifest.

Changed after two independent reviews: the comparison takes the text without comment lines and blank lines instead of parsed values. smol-toml rounds times to milliseconds and reads `"""a\` followed by `""""` as `a`, where Cargo reads `a"`, so a changed value could look equal. A manifest with a multi-line string always counts as changed. A comment behind a value and other layout count as a change, too. 339b587c of convesoft/mara still qualifies.
