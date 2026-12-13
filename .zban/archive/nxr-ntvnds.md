---
title: Check runtime input failures that can produce repeatable keys
status: done
type: bug
priority: deferred
tags:
  - deferred
  - backlog
discovered_from: nxr-aqgka5
created_at: 2026-11-20T16:16:40Z
closed_at: 2026-12-13T19:07:05Z
---

The normal failure fallback varies the value. The review of nxr-aqgka5 found four cases where Nx can still see the same key or stop hashing.

- [x] Kill the outer shell before its fallback and check repeated empty output.
- [x] Compare invalid UTF-8 in the task environment with raw bytes on stdout or stderr under C and C.UTF-8. See d329fa9 and b080a4f.
- [x] Test repeated process IDs in fresh namespaces without readable `/dev/urandom` or `date`.
- [x] Check a `CARGO_PROFILE_*` name that Cargo sees but dash drops as an invalid shell identifier.
- [x] Record actual hashes and failures for each case. Agree which need a fix and verify those through Nx’s hasher.

See `GOAL-TRUSTED-CACHE`, `REQ-ENV-ALLOWLIST`.

## Evidence on 57d3ee1

Linux x86_64, Nx 24.0.6, Node 26.15.0, Cargo 1.100.1, dash 0.5.13.5. I used the built plugin and a private copy of `subfolder-workspace` per case. The Nx daemon and remote cache were off. A private `sh` on PATH selected the toolchain command by its `end of variables` marker. Other inputs ran unchanged.

### Three stale local cache hits

I added `[profile."dév"]` with `inherits = "dev"`. The api build script copied Cargo's `OPT_LEVEL` into a compile-time variable that the binary printed. I ran `pnpm nx run api:build --profile=dév --output-style=static` with `CARGO_PROFILE_DÉV_OPT_LEVEL` set to 2, then 3. These are the api task hashes from Nx's `run.json`.

| Toolchain input | Level 2 | Level 3 | Binary at 3 |
| --- | --- | --- | --- |
| dash drops the name before awk | 10052874025681561882 | 10052874025681561882 | 2, hit |
| Outer sh runs `kill -KILL "$$"` before output | 15313393510393108804 | 15313393510393108804 | 2, hit |
| Fresh PID namespace, no random source or date | 7911204597752158423 | 7911204597752158423 | 2, hit |
| Same namespace setup with date | 10413734980797400769 | 12034185884673975429 | 3, miss |
| No awk or od, readable random source | 3363909644760241992 | 2563106407528928372 | 3, miss |

In each hit case, `--skip-nx-cache` produced 3. I moved that binary aside and ran again at 3. Nx reported `local-cache-hit` and restored a binary that printed 2.

- Cargo passed `-C opt-level=2` and `-C opt-level=3` to rustc in a separate offline build. Bash retained the Unicode name. Dash retained the ASCII control `CARGO_PROFILE_DEV_OPT_LEVEL`.
- Adding `envInputs = ["CARGO_PROFILE_DÉV_OPT_LEVEL"]` under `[workspace.metadata.nx]` gave `18048828958305874405` twice at 2 and `11105250400843261984` at 3 with dash. I checked this workaround through the Nx hasher only. It covers the named variable.
- The killed shell returned signal 9 with both streams empty. In the separate hasher fixture below, Nx gave it the same key as a successful empty command (`2371378917191751037`).
- Each unprivileged bubblewrap invocation used a fresh PID namespace and private empty `/dev` with a writable stderr sink. PATH held rustc alone, so awk failed and the fallback printed `process 2 1` each time. Adding date varied the suffix. I discarded a first setup where an unwritable sink also prevented date from running.

### Invalid UTF-8

I used `nx-rust/test/harness/inspect-workspace.cjs` to hash inferred `api:build` with the same profile in a copy without the binary changes. Both `C` and `C.UTF-8` produced the same results.

- Each of byte FF, byte FE and literal U+FFFD in `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER` gave `17595724150109042179`. ASCII x gave `5785540218335446800`. The toolchain command preserved the raw bytes when run directly. Node exposed EF BF BD to both the runtime input and a spawned child for either invalid byte. The repeated key alone does not show different Cargo inputs.
- A runtime command writing byte FF directly to stdout or stderr failed hashing with `invalid utf-8 sequence of 1 bytes from index 0`. Nx returned no key. The CLI stopped before running `api:build`. This fails closed.

### Maintainer decision

“Fix all three and retain current UTF-8 handling”. Keep Node's conversion and Nx's errors for raw streams. Cover the two failure paths with ASCII profile changes independently of dash.

### Implementation on 27be8d9

The built plugin again restored 2 for 3 after removing the binary. The killed shell gave 4555077367348525134 twice and the PID namespace gave 17147332365771065535 twice, both with CARGO_PROFILE_CUSTOM_OPT_LEVEL. Dash with CARGO_PROFILE_DÉV_OPT_LEVEL gave 11438594262055538724 twice. A healthy shell changed 15007773158000187397 to 13944641724069413417, then hit at 3.

Nx 24.0.6 ignores shell exit status. A throwaway executor hasher delegating to Nx made an api-only edit select all four builds and hid the inputs in `nx show target inputs`. Keep ADR-DECLARED-INPUTS. Declare non-shell names directly, replace PID fallback with a fresh value, and require evidence of output before allowing a successful entry. A command that dies before output cannot supply its own fallback.

### Built-plugin verification on cae79df

I removed the binary before each build and read api:build from Nx 24.0.6's run.json. With CARGO_PROFILE_CUSTOM_OPT_LEVEL set to 2, 3 and 3, killing the toolchain sh before output gave runtime hash 3244421341483603138 each time. Nx still computes a key. The executor reported “a runtime input did not finish” each time, status 1 with no successful entry or binary. The last task hash was 13455098968507165255.

| Probe | Level 2 | Level 3 | Level 3 again |
| --- | --- | --- | --- |
| Fresh PID namespace, rustc alone on PATH, no urandom or date | 1681738415229279616 | 5994025196603232806 | 2372887885854068267 |
| dash with CARGO_PROFILE_DÉV_OPT_LEVEL | 9993780942948439619 | 3645491979325166744 | 3645491979325166744, hit |
| Healthy shell with ASCII name | 4910796507545764176 | 6656625253324868228 | 6656625253324868228, hit |

All three rows printed 2, 3, 3. Changing only DÉV to TÉST at 3 first reproduced another hit with the same value under a different name. The key now includes the names too. TÉST gave 13199716717926821319 and printed the inherited level 0. Switching back to DÉV restored 3. The toolchain-update control selected only tasks of the affected workspace. PR #118 leaves explicit Clippy overrides in the existing runtime input. This change records completion around it without changing the lookup.

## Summary of Changes

Kept ADR-DECLARED-INPUTS and Nx's native hasher. The executor checks each plugin probe's completion record for this command before it can store a success. With the shell still killed, --skip-nx-cache built 3. A normal run then missed and failed safely at the same hash. A random command ID replaces repeatable PIDs when the random device is unavailable. Direct env inputs and a digest of non-shell names preserve the profile that Cargo reads. Retired RISK-RUNTIME-INPUT-LOSS. Node UTF-8 conversion and raw-stream hashing errors are unchanged.

Passed pnpm nx run-many -t build lint --parallel=1, pnpm nx format:check --all, both pnpm mara --no-daemon schema validate and project validate (0 errors, 0 warnings), and pnpm zban check. Ran berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand serially. runtime-restores.spec.ts passed 4, runtime-inputs.spec.ts 13, batch-builds.spec.ts 24, caching.spec.ts 49, test-mode.spec.ts 20 (one skipped and one todo), and the toolchain-update control in cache-keys.spec.ts passed. CI on the pull request covers the full unit and end-to-end suites under the machine's memory limit.

- [x] Prevent a deferred batch rehash from caching a successful build after the probe shell dies.

### Deferred batch rehash on dc4d228

With Nx 24.0.6, the daemon off and `build.dependsOn = ["...", "^build"]` in subfolder-workspace, I killed only the second toolchain shell of api:build at level 2. Nx stored the binary under 9946510859207189705. I warmed model, testkit and codegen at level 3, removed the executable and killed api's shell at level 3. Nx returned status 0 and a local hit at that same hash. The executable printed 2. The regression in 8115d7a failed expecting status 1.

Nx rehashes a deferred consumer after its batch when a producer missed. It stores that second key after the last executor check. Kept ADR-DECLARED-INPUTS and separated these chains for caching. The pre-task hook follows possible dependencies by target name across projects. Nx's switch covers every plugin for that command, so unrelated tasks can run separately too. A second hook that forces batching makes the executor reject the consumer before Cargo runs. An unrelated check still batches, and --skip-nx-cache batches the chain.

The executor also refuses an unrecognized nx_rust_input= format. Clippy's failed cd exits its subshell and the outer command records completion. With the installed createTaskGraph, selecting api:build and another root that depends on it yielded one build task for the default configuration, then one for an explicit release configuration. Retained the check for a completion per configuration. Five direct prepareTask fixtures bypass Nx hashing and now set NX_SKIP_NX_CACHE only in the call. The production guard and shared test environment are unchanged.

With the fix, level 2 printed 2 and hit again. A killed level 3 shell failed before creating a binary. --skip-nx-cache printed 3 and left no reusable success. With a healthy shell, level 3 missed, printed 3 and hit on repeat. The fixed-PID test, equal-value Unicode rename and ASCII controls passed. UTF-8 handling remains unchanged.

Ran eight suites one file at a time in the final CI-style pass with CI=true, GITHUB_ACTIONS=true and agent variables unset, using berth pnpm nx test nx-rust --testPathPatterns=<file> --skip-nx-cache --runInBand. runtime-restores passed 7, runtime-inputs 14, batch-builds 24, group-run 16, workspace-build 16, denied-warnings 6, test-target-option 13 (2 skipped and 1 todo), nextest-runs 11 skipped and 1 todo. Cargo Nextest is absent locally. Passed pnpm nx run-many -t build lint --parallel=1, pnpm nx format:check --all, both pnpm mara --no-daemon schema validate and project validate (0 errors, 0 warnings), and pnpm zban check. CI on PR #123 covers the full unit and end-to-end suites.
