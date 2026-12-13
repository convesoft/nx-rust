---
title: Check for stale build inputs when Nx processes scan concurrently
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-1tmme6
created_at: 2026-11-20T19:34:49Z
closed_at: 2026-12-13T18:17:57Z
---

Even after a context reset, Nx 24.0.6 can wait on `nx_files.lock` and reuse another process’s scan. A directory may have been listed before Cargo wrote a file that a build script uses. This can let Nx cache a result under a key that misses the file.

- [x] Hold the scan in a second process across the write. Check whether the post-build scan misses an undeclared file and whether the result can be restored. Record a negative result too.
- [x] Measure the cost of fresh scans and record the evidence here.
- [x] Record the maintainer's choice in Mara.
- [x] Check single and batched builds, declared inputs, and inspection failure with the compiled plugin.

See `REQ-BUILD-INPUT-CHECK`, `GOAL-TRUSTED-CACHE`.

## Cache reproduction

At b9ff8dd on Linux arm64 with Node 26.15.0, Nx 24.0.6 and Cargo 1.100.1, the built plugin restored a stale binary both with default batching and with `--batch=false`. The daemon and remote cache were off. Only the scratch workspace shared the scan.

1. Run `nx run cli:build` with an empty `gen` directory outside the Cargo workspace. In `rust/cli/build.rs`, signal a second process before writing. Have that process call Nx's `globWithWorkspaceContextSync` for `gen/**`. Pause it at `closedir` for `gen` after enumeration. A nonblocking lock attempt confirmed it held `nx_files.lock`.
2. Let the script create `../../gen/value` with A if absent, read it and pass it to the binary through `cargo::rustc-env`. Print `cargo::rerun-if-changed=../../gen`. The binary prints the embedded value. Cargo recorded the directory in `cli.d`. Release the scanner 20 ms after inotify reports the next open of the lock. The file held A at that open. The scanner returned no matches.
3. The build succeeded. The binary and the copy under `.nx/cache/11095090441610489151/rust/target/debug/cli` had the same SHA-256. Delete the output, write B to the file and rerun. Nx printed `cli:build  [local cache]` and restored the identical binary. It printed A. With `--skip-nx-cache` the binary printed B and the check failed on `gen/value, in the folder gen, which cargo records as a whole`.

Without the overlapping scan, two builds failed on that path and neither cached a binary. With `fileInputs = ["../../gen/**"]`, the overlapping build succeeded, changing the file to B caused a rebuild, and a subsequent restore printed B.

## Options tested

A trace in a scratch copy confirmed that the check's glob missed the file. A new Node process sharing the workspace data also missed it. An extra glob and reset caught it on a short wait. Holding the scanner until the second lock open, 60.01 s after the first, defeated that workaround. The second scan missed the file and Nx again restored A for B. No run set `NX_WORKSPACE_WALK_WAIT_MS`.

Both private scans below saw the undeclared file and failed the build without storing a binary while the original scan was still held. Each used the same private scan for the glob and the inspector.

- A child with its own `NX_WORKSPACE_DATA_DIRECTORY` kept Nx's existing inspector. The timing includes Node startup, module loading and passing the graph and results.
- An in-process native `WorkspaceContext` with a private directory avoided the child. The prototype had to replace the JavaScript inspector's initialization and construct the native inspector with Nx's project mappings. This depends on private Nx internals.

## Cost per single-crate group

Seven warm runs per option after one warmup, rotating the order. The fixture declared the directory. Each private scan started with an empty workspace data directory. All 56 measured `nx run cli:build --skip-nx-cache` commands passed and printed the expected value when the binary ran. Each inspection matched the declared file and listed all added files. Times in ms give the median and range for input inspection plus the full glob, including setup and cleanup of private data. The last column times the whole command with 10,000 extra 1 KiB files.

| Scan | 9 files | 10,009 files | Whole command |
| --- | --- | --- | --- |
| Current reset | 8.9 (7.5 to 12.1) | 28.8 (26.1 to 30.0) | 684 (662 to 705) |
| Extra glob and reset | 10.3 (9.4 to 13.4) | 45.2 (41.7 to 48.3) | 686 (642 to 721) |
| Private native context | 7.7 (7.2 to 8.7) | 37.7 (36.0 to 56.7) | 697 (656 to 738) |
| Private child | 88.2 (87.3 to 94.5) | 117.4 (115.2 to 120.4) | 767 (731 to 777) |

A separate profile counted about 20,000 read calls for each private scan against 104 for the current reset. The private scans each read about 10 MiB from the OS cache. The child spent a median 39 ms inside inspection with 10,009 files. Most of its time was outside that step. The whole-command ranges overlap for the in-process options. These runs do not measure large graphs, multiple crates or the frequency of the race.

## Decision

The maintainer chose one child per checked group. ADR-PRIVATE-BUILD-SCAN keeps Nx's own matching and ignore rules and accepts the startup cost. A shared workspace data directory can still produce a stale restore after a reset. The faster native prototype requires more private Nx APIs.

## Regression on 57d3ee1

The fixture makes Nx 24.0.6 read its pre-build archive through the plugin-worker path. This reproduces the stale listing without timing a lock release. After the first build printed A, the test deleted the binary, wrote B, reran the task, and executed the binary. In both `--batch` and `--batch=false`, the undeclared case returned `{"cached":true,"value":"A"}` before the fix. Both declared controls passed.

With the fix, both undeclared builds report `gen/value` and fail. The second runs Cargo and the binary prints B. With `fileInputs = ["../../gen/**"]`, both builds pass and deleting the binary again lets Nx restore B. A two-crate group used one process and removed its private workspace data. The check also failed with a missing inspector on supported Nx and with a child that exited successfully without a result.

## Follow-up

Affected-test selection still resets its in-process Nx context as in nxr-k1ahsd. A concurrent scan could also leave that selection with stale file ownership. This run did not establish a skipped test across processes. The follow-up nxr-dgv6zp covers concurrent selection and writes between inspection and the Git change list under REQ-SELECTION-SAFETY.

## Summary of Changes

Implemented ADR-PRIVATE-BUILD-SCAN and updated REQ-BUILD-INPUT-CHECK and RISK-UNDECLARED-INPUTS. Each checked group now runs Nx's inspector and directory listing in one child with private workspace data after Cargo finishes. A failed scan or incomplete response fails the unverified tasks. The opted-in newer Nx warning remains.

On main 27be8d9 with this change, the four suites nx-task-files.spec.ts, nx-bridge.spec.ts, build-input-check-listing.spec.ts and build-input-check.spec.ts passed separately with `berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand`. They cover the binary regression and controls above, private process reuse and cleanup, and inspection failure. A separate compiled-plugin smoke check rejected a circular graph for both tasks and removed the private directory.

`berth pnpm nx run-many -t build lint --parallel=1`, `pnpm nx format:check --all`, `pnpm mara --no-daemon schema validate`, `pnpm mara --no-daemon project validate` and `pnpm zban check` passed. CI on the pull request covers the full unit and end-to-end suites because of the local memory limit.

After review, reproduced a checked build failing when Nx rejected the scan folder under a temporary directory writable by everyone without the sticky bit. The diagnostic now explains that nx-rust created the private folder and names TMPDIR as the remedy. The new test failed on the old message, then passed with the fix and verified that a retry with private permissions built without a cache hit. All 12 build-input-check-listing tests, build, lint, formatting, Mara schema and project validation and zban checks passed.

A private TMPDIR under a parent writable by everyone without the sticky bit also failed. The remedy now covers ownership and permissions on parent directories. The two permission cases failed on the old advice and passed after the change. Both retries succeeded without a cache hit after fixing only the unsafe folder. All 13 listing tests passed in CI mode, along with build, lint, formatting, Mara schema and project validation and zban checks.

The retry tests now check the Cargo call log because Nx can report a hit as existing outputs matching the cache. Both retries ran cargo build. A third, unchanged run in each case made no task calls. The failed-inspector cases also check the build call in both batch modes. All 13 listing tests passed again, along with build, lint, formatting, Mara schema and project validation and zban checks.
