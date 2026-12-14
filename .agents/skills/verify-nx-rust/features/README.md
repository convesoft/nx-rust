# nx-rust verification map

Build and run [doctor](../SKILL.md#doctor) once from the repository root. Choose the user path below or run `.agents/skills/verify-nx-rust/verify.cjs all` for all four. Each command in a feature file describes a step the helper performs in a disposable consumer. Running those Nx commands in the plugin repository would target the wrong projects.

| User path                                                     | Recipe            | Evidence to inspect                                       |
| ------------------------------------------------------------- | ----------------- | --------------------------------------------------------- |
| Discover projects and dependencies                            | [graph](graph.md) | Five projects, the API dependencies and workspace members |
| Restore a deleted program and rebuild after a dependency edit | [cache](cache.md) | Program output, hashes, dependency record and Cargo calls |
| Check two crates together or separately                       | [batch](batch.md) | One, zero and two Cargo checks in order                   |
| Diagnose a failed Rust assertion and retry                    | [test](test.md)   | Named failure with exit 1 and repaired test with exit 0   |

Use the feature name in `steps.jsonl` to find the commands and observations. Report the exact scope, evidence directory and any unverified entries. Each recipe starts with a new fixture. Only steps within a recipe share prior state.
