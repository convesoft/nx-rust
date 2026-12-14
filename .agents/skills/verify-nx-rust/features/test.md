# Rust test failure and recovery

Prove that a failing Rust assertion reaches the Nx command and that a corrected assertion passes. See `REQ-TEST-RUNNER`.

## Sub-features

- `test-fail` reports a specific unit test failure.
- `test-retry` runs the repaired test successfully.

## How to get to it (user POV)

- Run `nx run api:test --output-style=static` before and after the repair.

## Driving it with verify.cjs

Preconditions:

- The [baseline](README.md) uses the default Cargo runner. The API library contains `uses_the_test_kit`.

Run `.agents/skills/verify-nx-rust/verify.cjs test`.

- **Fail.** In the copied API assertion the helper replaces `"testkit"` with `"deliberate-mismatch"`. Expect status 1, the mismatch text and `uses_the_test_kit ... FAILED`.
- **Repair.** The helper restores the source and repeats the command. Expect status 0 and `uses_the_test_kit ... ok`. Check for `cargo test` in both command records.

## Gotchas

- An unrelated compile failure or missing tool cannot satisfy the named failure check.
- Several Cargo calls can belong to one test task. The first failing Nx invocation is intentional. The helper itself should exit zero.
