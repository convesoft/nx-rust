---
title: Equal checkouts get different fmt-check keys when a rustfmt file above the repository links into a crate
status: todo
type: bug
priority: low
discovered_from: nxr-j675ja
created_at: 2026-12-25T20:14:39Z
---

Nx combines the runtime inputs of a task in the order of their commands. Each command starts with a record key, which nxr-j675ja bases on a name for the input instead of its command, so that every checkout gets the same order. One name still holds an absolute path: the input that reads through a linked rustfmt file outside the repository, `tool link <file>` in `linkedFileInputs` of `nx-rust/src/graph/inputs.ts`.

The review of pull request 189 reproduced it: with a `.rustfmt.toml` in the folder above the repository that links into a crate, `fmt-check` got two different keys across six equal checkouts. The commits before that pull request behave the same way. The effect is a needless cache miss, never a wrong result.

- [ ] Name the input after something that is equal in every checkout, such as the file name, as `print-linked-file.ts` already prints it for a file outside the repository, and keep the names of one target's inputs distinct
- [ ] Extend the test of checkouts in different folders in `linked-files.spec.ts` with this case

Done when: equal checkouts with such a link get the same `fmt-check` key.
