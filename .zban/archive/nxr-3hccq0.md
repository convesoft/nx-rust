---
title: Replace duplicated Delegation table in AGENTS.md with global inheritance
status: done
type: task
created_at: 2026-12-30T21:32:23Z
closed_at: 2026-12-30T21:32:32Z
---

Replace the duplicated 5-row delegation table in root `AGENTS.md` with a note inheriting global `AGENTS.md`.

## Tasks

- [x] Replace `## Delegation` in `AGENTS.md` with `Delegation inherits global \`AGENTS.md\`.`
- [x] Run formatting and assumptions checks (`pnpm nx format:check --all`, `dev check --variant assumptions`)
- [x] Pass CI on the pull request (`Build, lint, test and format` and `End-to-end tests`)

## Summary of Changes

- Replaced the duplicated `## Delegation` intro and 5-row table in `AGENTS.md` with `Delegation inherits global \`AGENTS.md\`.` while keeping the `## Delegation` heading and `#delegation` anchor referenced by the review step.
- Local checks passed: `dev check --variant assumptions` (`mara --no-daemon schema validate`: 0 errors, 0 warnings; `mara --no-daemon project validate`: 0 errors, 0 warnings; `zban check`: No problems found) and `pnpm nx format:check --all` (exit 0).
- Approaches tried and ruled out: none needed; the edit was an exact replacement of the section body.
- CI on the pull request covers `Build, lint, test and format` and `End-to-end tests`. The pushed head is reviewed independently before merge.
