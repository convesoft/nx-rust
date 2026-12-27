---
title: Run every project command through dev (set-up-project-commands)
status: done
type: task
created_at: 2026-12-27T09:44:03Z
closed_at: 2026-12-27T09:56:59Z
---

Agents and skills look up a project's commands with `dev list --json`, which reads the root `dev.toml`. This repository registers them in `t3.json` only. Declare them in `dev.toml`, with the same results as the direct commands.

The package scripts and Nx targets stay, because `dev` calls them. CI keeps calling its commands directly, because `dev` is not installed there. A machine without `dev` runs the commands in `dev.toml` directly.

- [x] `dev.toml` declares setup, `build`, `test`, `check` with the variant `assumptions`, `verify nx-rust`, `verify e2e` and `checks`
- [x] `t3.json` is gone, because it holds no worktree hook
- [x] `AGENTS.md` names the `dev` calls
- [x] Each call has the exit status, output and test counts of its direct command, for a pass and for a failure, with uncached runs
- [x] No task takes two Berth slots

## Summary of Changes

- Added `dev.toml`, which calls the package scripts, Nx targets and the verify-nx-rust driver. `verify nx-rust` first builds the plugin without the Nx cache, because the driver refuses a build older than the source and a replayed build keeps its old date. `checks` runs `check`, its variant `assumptions` and `test`. It leaves out the end-to-end suite, which `AGENTS.md` requires only for changed plugin behavior.
- Removed `t3.json` and changed the command names in `AGENTS.md`.

Compared each `dev` call with its direct command with `dev` 0.2.1 and `NX_SKIP_NX_CACHE=true`, in two checkouts of 9ff2549. The exit status was the same in every pair, and the output differed only in times, order, paths, generated versions and the lines that `dev` adds for a call with several steps.

- Pass: setup, build, check, assumptions, `verify nx-rust` (four drives), `verify e2e` (23 passed), `test graph.spec cache-keys`, and the full unit suite. Its 1,288 cases have the same status one by one: 1,263 passed, 25 skipped for missing tools, none failed.
- Failure (exit status 1 in both forms): an outdated lockfile, a type error in build and check, a badly formatted file, an unknown Mara marker, a failing unit test, a file filter without a match, a failing drive and a failing end-to-end test.

`berth status` shows one slot for each running task.
