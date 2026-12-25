---
title: Keep CI passing when the hosts of Mara's grammars are down
status: done
type: bug
created_at: 2026-12-25T16:49:19Z
closed_at: 2026-12-25T16:49:24Z
---

## Goal

An outage of the servers that hold Mara's pinned grammars does not fail a CI run whose code is fine.

## Context

"Build, lint and format" downloads the grammars on every run, with one retry. Runs 51815488057 and 51816743284 on 25 December failed in that step. The log of the first shows HTTP 503 from raw.githubusercontent.com. `mara code add` uses no network for a grammar that is already in `~/.cache/mara/grammars`.

## Done when

- [x] `mara code add` for all three languages and `mara project validate` pass without a network on a filled cache.
- [x] CI on the pull request saves the cache, and a second run restores it and downloads nothing.

## Summary of Changes

`ci.yml` caches `~/.cache/mara/grammars` and `~/.cache/mara/tests` (the pinned test queries), keyed on `.mara/config.toml`, before the step that fetches the grammars. After a change of the configuration, the last cache is restored and only new pins are downloaded.

Checked in a network namespace without a network, in a new home folder that held only those two folders: `mara code add` reported "already in the grammar cache" for typescript, javascript and yaml, and `mara project validate` passed. CI on the pull request covers saving and restoring the cache.

A run without any cache still needs the hosts. That applies to the first run and after GitHub evicts the entry.
