---
title: Check whether a hidden path changes discovery errors behind a visible patch
status: draft
type: bug
discovered_from: nxr-0wwh04
created_at: 2026-12-13T19:34:12Z
---

Review of #132 found that a visible other using a [patch] for parser fails graph creation when parser depends by path on lexer and lexer's workspace lists a missing member. Adding an excluded lib with a direct path to lexer changes the failure to a warning and leaves tasks uncached. Discovery visits the workspace-only path first.

- [ ] Reproduce with and without the excluded lib and check whether traversal order changes the result.
- [ ] Check the fatal error policy across redirections under REQ-DIAGNOSTICS. Keep cache protection for all affected keys under REQ-INPUT-FILES wherever discovery continues.
