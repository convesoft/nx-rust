---
title: Migrate nx-rust to the four-flavour Mara template
status: done
type: task
created_at: 2026-12-13T13:36:20Z
closed_at: 2026-12-13T14:05:31Z
---

Keep the user guide and durable decisions while replacing prose verification with links to executable checks. Preserve plugin behavior.

## Done when

- [x] Inventory the existing documents and pin plugin behavior.
- [x] Migrate the schema, guides, contracts, code links and agent instructions.
- [x] Validate the graph, inspect both views and run the repository checks.

## Summary of Changes

Migrated 14 guide files from 2,178,220 to 244,494 bytes. Preserved the original anchors for 91 of 283 items, including all 41 accepted requirements. Replaced prose checks with 229 implementation, 95 test and 3 structural links. REQ-COMPATIBILITY retains automated checks and the macOS gap accepted by ADR-CI-LINUX-ONLY through RISK-MACOS-UNVERIFIED.

Compared 245 source and test files with the baseline using the TypeScript printer. Only four production strings changed, removing obsolete references from dotenv diagnostics. Checked 309 local documentation links. Removing three enforcement markers in an isolated copy triggered the expected three validation errors.

- `pnpm nx format:write` and `pnpm nx format:check --all` passed.
- `pnpm mara --no-daemon schema validate` and `pnpm mara --no-daemon project validate` passed with zero errors and warnings. Checked enforcement-map, file-grounding on nx-rust/src/graph/inputs.ts and grounding on REQ-INPUT-FILES.
- `pnpm zban check` passed.
- `pnpm nx run-many -t build lint test` passed all 8 tasks. All 86 unit suites passed with 2,123 tests passed, 74 skipped and 12 todo.
- `pnpm nx e2e nx-rust-e2e --output-style=static` passed all 28 tests on Linux with Cargo 1.100.1 after the unit run.
