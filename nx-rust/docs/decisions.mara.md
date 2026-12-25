# Decisions and risks

## Decisions

---

<a id="01M78RC7T7GK1RSH8S11ZV38EZ"></a>

### Discover members without resolving dependencies

| Type        | Decision                                                               |
| ----------- | ---------------------------------------------------------------------- |
| ID          | ADR-METADATA-NO-DEPS                                                   |
| Status      | Accepted                                                               |
| Enforcement | behavioral                                                             |
| Justifies   | [REQ-INFERRED-PROJECTS](workspaces.mara.md#01M78FHG7FTJGK8AM848F0DHR4) |
| Justifies   | [REQ-NO-MANIFEST-WRITES](setup.mara.md#01M78FHG7F8PRTX5Q1T77QNQ1K)     |

Use `cargo metadata --no-deps` to discover workspace members. Graph creation must work offline and leave the lockfile alone.

We rejected full resolution because it can fetch crates or update the lockfile.

---

<a id="01M7AY77VPMGWNN9SVRD56JAPH"></a>

### Share metadata only within one graph computation

| Type        | Decision                                                               |
| ----------- | ---------------------------------------------------------------------- |
| ID          | ADR-NO-METADATA-CACHE                                                  |
| Status      | Accepted                                                               |
| Enforcement | behavioral                                                             |
| Justifies   | [REQ-INFERRED-PROJECTS](workspaces.mara.md#01M78FHG7FTJGK8AM848F0DHR4) |

Request fresh reports on each graph computation. Limit reuse to that computation.

We rejected a disk cache because new implicit targets, Cargo configuration, or toolchain changes can invalidate a report without a manifest edit.

---

<a id="01M78FHG7F89HNQ2GAMHTHFRC2"></a>

### Preserve development dependencies and cycles

| Type        | Decision                                                                  |
| ----------- | ------------------------------------------------------------------------- |
| ID          | ADR-ALL-DEP-KINDS                                                         |
| Status      | Accepted                                                                  |
| Enforcement | behavioral                                                                |
| Justifies   | [REQ-DEPENDENCY-EDGES](workspaces.mara.md#01M78FHG7FCAFQC6190Y3J4B5A)     |
| Justifies   | [REQ-CROSS-WORKSPACE-DEPS](workspaces.mara.md#01M78FHG7F66H6NHB2TKC89D15) |

Include normal, build, and development dependencies in the project graph. Keep cycles out of task ordering.

We rejected dropping development edges because a test helper change would miss its consumers.

---

<a id="01M7ACCPE3JYNPZCK42RZG5H3H"></a>

### Track Cargo.lock through a workspace task

| Type        | Decision                                                           |
| ----------- | ------------------------------------------------------------------ |
| ID          | ADR-LOCKFILE-TASK                                                  |
| Status      | Accepted                                                           |
| Enforcement | behavioral                                                         |
| Justifies   | [REQ-EXTERNAL-DEPS](workspaces.mara.md#01M78FHG7FCVSEDGQW30RSSCMA) |

Use one lockfile task per workspace. Key consumers on the relevant digests and leave registry crates out of the Nx project graph.

We rejected external nodes because Nx 24 cannot identify changed Cargo nodes after a lockfile-only edit.

---

<a id="01M78FHG7FCE6NXVG4J9K82XME"></a>

### Leave dependency builds to Cargo

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-NO-RUST-BUILD-DEPS                                              |
| Status      | Accepted                                                            |
| Enforcement | behavioral                                                          |
| Justifies   | [REQ-NO-RUST-TASK-DEPS](targets.mara.md#01M78FHG7FGDP772BSP1FSAYKN) |

Use crate edges for affected selection. Let Cargo compile dependencies without scheduling a separate Nx build for each one.

We rejected a blanket `^build` dependency because it duplicates Cargo work and turns development cycles into task cycles.

---

<a id="01M78FHG7FYVQP1W5GZC509GEF"></a>

### Cache results and final artifacts

| Type        | Decision                                                           |
| ----------- | ------------------------------------------------------------------ |
| ID          | ADR-RESULTS-ONLY-CACHE                                             |
| Status      | Accepted                                                           |
| Enforcement | behavioral                                                         |
| Justifies   | [REQ-CACHE-OUTPUTS](caching.mara.md#01M78FHG7FR6HKPFNAN6P607RX)    |
| Justifies   | [REQ-CARGO-UNCHANGED](caching.mara.md#01M78FHG7F5VCD6HDS9R6HDS3Z)  |
| Justifies   | [REQ-ARTIFACT-CACHE](artifacts.mara.md#01M78FHG7FWCZAQ21ZSKRABR4B) |

Let Nx restore task results and declared final files. Cargo alone owns intermediate files and fingerprints.

We rejected caching the whole build directory because a partial restore can leave Cargo with inconsistent state.

---

<a id="01M78FHG7FGX22WZF138Z8K89G"></a>

### Expose cache inputs to Nx

| Type        | Decision                                                               |
| ----------- | ---------------------------------------------------------------------- |
| ID          | ADR-DECLARED-INPUTS                                                    |
| Status      | Accepted                                                               |
| Enforcement | behavioral                                                             |
| Justifies   | [REQ-INPUT-FILES](caching.mara.md#01M78FHG7F5EMJYNVQRAZX9C63)          |
| Justifies   | [REQ-BUILD-SCRIPT-INPUTS](caching.mara.md#01M78FHG7FC47G6VCHVQBY6JT2)  |
| Justifies   | [REQ-FILE-INPUTS-HASHABLE](caching.mara.md#01M7AE8CZ89406C7ZQ4FS2ST0V) |

Declare inputs before scheduling, including files outside a crate. A post-build check can detect omissions but cannot repair a previous cache hit.

We rejected custom hashing or learning inputs on a miss because Nx must select affected tasks before execution.

Nx 24 hashes even an empty result from a killed shell. Require the plugin's probes to record completion for the current command before the executor can store a success. A second run of the probe cannot prove what happened during hashing. A custom hasher would make Nx select every task that uses it.

Nx combines runtime inputs in the order of their commands. Start each probe's command with a record named after the probe, not after its command, which names folders of the machine, so that checkouts with the same inputs get the same key.

Nx 24 can hash a batch task again after the executor returns when a dependency in the batch misses. No executor can check that second result. Run tasks separately when a cached Cargo target depends on another target of the same executor. Leaving the consumer for a later batch would reuse the key from before the producer ran, even when the consumer reads the producer's output.

---

<a id="01M7AN094P6S3K7M62DNC8P15H"></a>

### Keep graph and hash computation offline for rustup

| Type        | Decision                                                        |
| ----------- | --------------------------------------------------------------- |
| ID          | ADR-GRAPH-NO-TOOLCHAIN-INSTALL                                  |
| Status      | Accepted                                                        |
| Enforcement | behavioral                                                      |
| Justifies   | [REQ-TOOLCHAIN-KEY](caching.mara.md#01M78FHG7FRC3KSSDACETE745J) |
| Justifies   | [REQ-DIAGNOSTICS](setup.mara.md#01M78FHG7FGW9BB3M4MCE52PEG)     |

Report a missing toolchain when reading workspaces or hashing tasks. Leave installation to the user.

We rejected automatic downloads because even an unrelated Nx command can trigger graph creation.

---

<a id="01M78FHG7F9MD0KQ68Y5CC4HK5"></a>

### Batch compatible tasks while preserving per-crate results

| Type        | Decision                                                     |
| ----------- | ------------------------------------------------------------ |
| ID          | ADR-BATCH-EXECUTOR                                           |
| Status      | Accepted                                                     |
| Enforcement | behavioral                                                   |
| Justifies   | [REQ-BATCHING](execution.mara.md#01M78FHG7FRS15ZD38BR42JSK7) |

Let Nx select and cache each crate. Share Cargo calls only across compatible tasks.

We rejected one workspace task because a single crate change would invalidate every result.

---

<a id="01M7FZHXES8CVY46H25QJG3BV7"></a>

### Keep task names out of Cargo environments

| Type        | Decision                                                        |
| ----------- | --------------------------------------------------------------- |
| ID          | ADR-TASK-NAME-VARIABLES                                         |
| Status      | Accepted                                                        |
| Enforcement | behavioral                                                      |
| Justifies   | [REQ-BATCHING](execution.mara.md#01M78FHG7FRS15ZD38BR42JSK7)    |
| Justifies   | [REQ-ENV-ALLOWLIST](caching.mara.md#01M78FHG7FB30V9FZNFF0TFHC1) |

Omit `NX_TASK_TARGET_PROJECT` and `LERNA_PACKAGE_NAME` for both single and batched runs. Neither identifies a multi-crate invocation.

We rejected passing the first project name because changing task order would change the environment.

---

<a id="01M78FHG7F9M47HN1VS68YT9K3"></a>

### Keep features stable across batches

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-WORKSPACE-FEATURES                                              |
| Status      | Accepted                                                            |
| Enforcement | behavioral                                                          |
| Justifies   | [REQ-STABLE-FEATURES](execution.mara.md#01M78FHG7FNYQZJD8HRKA23YRY) |

Use workspace-wide feature resolution. Fall back to a workspace build when a narrower selection cannot preserve the feature set.

We rejected resolving only affected crates because selection could change a shared dependency without changing the task key.

---

<a id="01M7X59APKESA509GHH54BNQW7"></a>

### Isolate final files during workspace and artifact builds

| Type        | Decision                                                             |
| ----------- | -------------------------------------------------------------------- |
| ID          | ADR-STAGED-BUILDS                                                    |
| Status      | Accepted                                                             |
| Enforcement | behavioral                                                           |
| Justifies   | [REQ-CACHE-OUTPUTS](caching.mara.md#01M78FHG7FR6HKPFNAN6P607RX)      |
| Justifies   | [REQ-CARGO-UNCHANGED](caching.mara.md#01M78FHG7F5VCD6HDS9R6HDS3Z)    |
| Justifies   | [REQ-ARTIFACT-TARGETS](artifacts.mara.md#01M78FHG7FP44K4K3TDR87ZFQS) |

Stage final files for workspace-wide builds and addon or wasm compilation. Publish only the files each task owns. Keep Cargo intermediates shared.

Refuse builds of the same crate in one command when the plugin detects overlapping Nx outputs. Check the crate's final files, their Cargo dependency records and literal paths. Include uncached builds with resolved outputs because Cargo can still overwrite a file that Nx restores or stores for another build. Builds without outputs do not participate. Test and bench batches put back only files that a cached build stores.

Use Nx to match known files against both output lists, including exclusions. For custom outputs, compare the fixed parts of corresponding path segments. Different profiles or incompatible filename endings can rule out a collision. A matched folder includes its descendants, so `dist/*.node` and `dist/*/*.node` can overlap under a folder named `x.node`.

Refuse possible overlaps unless an exclusion covers the shared paths. For example, `!dist/abc/pa.?` removes the overlap between `dist/*/pa.?` and `dist/abc/*.d`. Guessing filenames missed `dist/pa.d` for `dist/pa.?` and `dist/*.d`.

Compare each pair of inclusions once per checked build and peer. Check exclusions only for pairs that can overlap. Stop aligning segments at `**`, an alternative that spans folders, a group that can match an empty segment or a negated group such as `!(pa.d)`. Nx can store descendants of a folder that the group rejects by name.

For known files under negated groups, match inclusions and exclusions separately. Check parent paths directly because appending `/**` can change which files Nx matches. For example, `dist` with `!dist/!(pa.node)` stores `dist/pa.node`, and `dist/!(debug)` can store `dist/debug/pa`. For unknown paths, avoid using a list's exclusions to rule out a collision if any exclusion contains a negated group. It can put back paths that another exclusion removes on its own.

The check never expands alternatives, enumerates filenames or searches the filesystem. It can refuse disjoint patterns when fixed prefixes and suffixes do not settle the match or when several exclusions together remove the overlap.

Run builds with overlapping outputs in separate Nx commands. When every build hits the cache, Nx restores the files without calling the executor. The plugin cannot prevent one restore from replacing another.

We rejected linking directly into the shared output directory because one build can overwrite a sibling's restored executable.

---

<a id="01M7DJ8QGMASKGT057YS8Z9QBY"></a>

### Order tests that replace build executables

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-TEST-AFTER-BUILD                                                |
| Status      | Accepted                                                            |
| Enforcement | behavioral                                                          |
| Justifies   | [REQ-NO-RUST-TASK-DEPS](targets.mara.md#01M78FHG7FGDP772BSP1FSAYKN) |
| Justifies   | [REQ-CACHE-OUTPUTS](caching.mara.md#01M78FHG7FR6HKPFNAN6P607RX)     |

Order a test after its build when Cargo can replace the same executable. Leave unrelated tasks independent.

We rejected parallel writers because a test can replace a binary before Nx stores the build.

---

<a id="01M7FZHXESE3W8G8747SRPX9GP"></a>

### Order all executable writers in a workspace test

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-WORKSPACE-TEST-EXECUTABLES                                      |
| Status      | Accepted                                                            |
| Enforcement | behavioral                                                          |
| Justifies   | [REQ-CACHE-OUTPUTS](caching.mara.md#01M78FHG7FR6HKPFNAN6P607RX)     |
| Justifies   | [REQ-STABLE-FEATURES](execution.mara.md#01M78FHG7FNYQZJD8HRKA23YRY) |

Under `workspace-build`, wait for every build whose executable the test command can replace. Do not restrict the dependency to the selected crate.

We rejected ordering only that crate because Cargo may relink other workspace members.

---

<a id="01M78FHG7FWYPHVZ9TAHHZ0A5N"></a>

### Key one test target by mode

| Type        | Decision                                                         |
| ----------- | ---------------------------------------------------------------- |
| ID          | ADR-ONE-TEST-TARGET                                              |
| Status      | Accepted                                                         |
| Enforcement | behavioral                                                       |
| Justifies   | [REQ-TEST-MODE-KEY](testing.mara.md#01M78FHG7FS5MHY2P1ZPS6D403)  |
| Justifies   | [REQ-AFFECTED-TESTS](testing.mara.md#01M78FHG7FNTNJW0STSNNP2AF5) |

Keep one `test` target. Distinguish full and affected runs in its cache key so a subset can never satisfy a full request.

We rejected separate targets because pipelines would have to select between them.

---

<a id="01M7DMTE8WN7QHDS5925MFCEVV"></a>

### Select binaries after workspace compilation

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-TEST-SELECTING-RUNNER                                           |
| Status      | Accepted                                                            |
| Enforcement | behavioral                                                          |
| Justifies   | [REQ-TEST-RUNNER](testing.mara.md#01M78FHG7F7FAB8GC789E3MHB9)       |
| Justifies   | [REQ-DOCTESTS](testing.mara.md#01M78FHG7FWPF1WTP90ASPYEMV)          |
| Justifies   | [REQ-STABLE-FEATURES](execution.mara.md#01M78FHG7FNYQZJD8HRKA23YRY) |

For `cargo test` under `workspace-build`, filter host test binaries at execution and run all workspace doctests. If a custom host runner may apply, run crates separately.

We rejected package filters because they change feature resolution.

---

<a id="01MAKSFYTAE1VZJYP07R2E32QX"></a>

### Split nextest reports by crate

| Type        | Decision                                                       |
| ----------- | -------------------------------------------------------------- |
| ID          | ADR-CRATE-TEST-REPORTS                                         |
| Status      | Accepted                                                       |
| Enforcement | behavioral                                                     |
| Justifies   | [REQ-TEST-REPORTS](testing.mara.md#01MAKSFYTA8YHJCYKRW69P76D4) |

Split the report of each nextest run into one file per crate, and declare the file as an output of the crate's `test`.

Give each configuration of `test` a folder of its own. Nx can tell configurations
apart in an output only by an option, so the plugin sets `junitFolder` in each
one that it knows from Cargo metadata. We rejected a file name such as
`<crate>.<configuration>.xml`, because Nx reads some characters of a
configuration's name as a glob pattern and the name can hold a slash.

We rejected one file per group. The crates of a group depend on which results the cache holds, so its name would change between commands, old files would repeat cases, and no single task could restore it.

---

<a id="01M7J59DN6SH9F9NGK13ETDBVZ"></a>

### Use coverage only for changes it can explain

| Type        | Decision                                                           |
| ----------- | ------------------------------------------------------------------ |
| ID          | ADR-AFFECTED-TESTS-WIDENING                                        |
| Status      | Accepted                                                           |
| Enforcement | behavioral                                                         |
| Justifies   | [REQ-SELECTION-SAFETY](testing.mara.md#01M78FHG7F81B81DHEYS6QEQVS) |
| Justifies   | [REQ-AFFECTED-TESTS](testing.mara.md#01M78FHG7FNTNJW0STSNNP2AF5)   |

Widen for known changes outside runtime coverage, including build scripts and declared files. If the selection cannot be validated, run the full suite.

A change to an input of a crate with a binary runs every test that can start
that binary. Leave those tests to coverage only where the repository sets
`executableCoverage`, the baseline shows that tests' coverage reached every
binary of the crate, and coverage can narrow the changed file. This holds for
the binary's own integration tests and for the tests of crates that link the
crate through normal or dev dependencies. cargo-affected does not file the
library roots behind a started binary under the tests of any other crate.

Put the crates that this applies to in the test mode's cache key, because the
commit of a baseline does not tell whether its coverage follows binaries.

We rejected deciding by cargo-affected's version, because builds with and
without the coverage of started binaries both report 0.4.1. We rejected
deciding by the baseline alone, because it cannot show a test whose binary
dropped its profile. We rejected the option alone, because an older
cargo-affected would then leave out tests without notice.

Check the baseline context before `cargo affected status`. Read file inputs
again after Git lists changes. Check both lists for ignored inputs because
Git cannot report one that appeared or disappeared during status.

If a changed file exists in the Nx workspace but the Nx scan missed it,
run the group's full suite. Another process can supply an older scan even
after a reset, so the list of owners can be incomplete.

We rejected trusting coverage alone because compile-time reads and new tests can have no coverage rows.

---

<a id="01M7J8GXGNJ2X4GBGAJW7N0ZMS"></a>

### Check the context of a coverage baseline

| Type        | Decision                                                           |
| ----------- | ------------------------------------------------------------------ |
| ID          | ADR-AFFECTED-BASELINE-CONTEXT                                      |
| Status      | Accepted                                                           |
| Enforcement | behavioral                                                         |
| Justifies   | [REQ-BASELINE](ci.mara.md#01M78FHG7FMF300FJ3R9NCWRAZ)              |
| Justifies   | [REQ-SELECTION-SAFETY](testing.mara.md#01M78FHG7F81B81DHEYS6QEQVS) |

Reuse coverage only in a compatible build and test context. Discard an incompatible selection even if its commit is reachable.

With `skipDependencyCoverage`, record the option but not the wrapper that the
plugin sets for the collection. Take the instrumentation only from registry and
git sources, whose changes show in `Cargo.lock`, and keep it for those that
depend on a local crate: they compile its generic, inline and macro code. We rejected taking it from
every crate outside the workspace, because an edit to a `path` dependency would
then select no tests.

Read from the baseline's crate root rows whether its paths start at the Cargo
workspace, as cargo-affected 0.4.1 files them, or at the top of the git
repository, as later builds do. Compare the rows with Cargo's targets, and a
crate root that is gone with the commit of its collection. Run the full suite, and collect everything,
where the baseline holds both or the report's paths start elsewhere: `--diff`
would keep rows that the other build never matches. Collect everything too
where tests are due and the changed files do not show the folder. We rejected deciding by
cargo-affected's version, because both kinds of build report 0.4.1, and
deciding by the report alone, because it does not show what the baseline holds.

Ignore `NEXTEST_TEST_THREADS` and `NEXTEST_RETRIES` unless an input declares
them. They schedule a run and change neither the
build, the set of tests, nor the code that a test reaches. They stay in the
cache key of `test` because they can change a test's result.

After a failed `--diff`, keep the previous record only where cargo-affected
exits with 1, its status for errors of its own, and every table of the database
holds the same rows as before. The record then still describes the data, and
changes are still compared with the commits of the earlier collections. The
comparison leaves out `fingerprints.last_seen`, which cargo-affected sets at each
selection and reads only to evict old data. We rejected comparing the file's
bytes, because that time changes them, and comparing only counts and commits,
because other coverage can have the same. This includes a failing
test where no test's coverage could be read: cargo-affected reports its own error
and stores nothing. Any other failing test ends with nextest's status and leaves
no record, because its coverage can be incomplete. We rejected matching
cargo-affected's message, because the plugin would have to capture the output of
the tests and the wording can change.

We rejected an option for the threads of a collection because the context
would still hold the variable for everyone who sets it.

We rejected checking only the commit because feature and toolchain changes can alter test behavior.

---

<a id="01M7J3B4MG430J5R1KA7TD5WZW"></a>

### Support napi-rs 3 addons

| Type        | Decision                                                             |
| ----------- | -------------------------------------------------------------------- |
| ID          | ADR-NAPI-RS-3                                                        |
| Status      | Accepted                                                             |
| Enforcement | behavioral                                                           |
| Justifies   | [REQ-ARTIFACT-TARGETS](artifacts.mara.md#01M78FHG7FP44K4K3TDR87ZFQS) |

Build host addons with napi-rs 3 and CLI 3.4.0 or later in the 3.x series. Exclude older binding formats and cross-compilation.

We rejected supporting multiple CLI generations because CLI 2 would have to run Cargo again to produce bindings.

---

<a id="01M7J3B4MGB6VKYKPMJ2EVTA7K"></a>

### Share Cargo intermediates for Node addons

| Type        | Decision                                                             |
| ----------- | -------------------------------------------------------------------- |
| ID          | ADR-NAPI-SHARED-BUILD-DIR                                            |
| Status      | Accepted                                                             |
| Enforcement | behavioral                                                           |
| Justifies   | [REQ-CARGO-UNCHANGED](caching.mara.md#01M78FHG7F5VCD6HDS9R6HDS3Z)    |
| Justifies   | [REQ-ARTIFACT-TARGETS](artifacts.mara.md#01M78FHG7FP44K4K3TDR87ZFQS) |

Keep the workspace build directory for `napi-build`. Accept rebuilds when type generation changes the build script environment.

We rejected an isolated build directory because it duplicates dependencies and breaks reuse with plain Cargo.

---

<a id="01M7DBRA91HC8EJYF8D7XME1FV"></a>

### Read release dependents from manifests

| Type        | Decision                                                  |
| ----------- | --------------------------------------------------------- |
| ID          | ADR-RELEASE-DEPENDENTS                                    |
| Status      | Accepted                                                  |
| Enforcement | behavioral                                                |
| Justifies   | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Use versioned normal and build dependencies for dependent bumps. Update matching requirements even where an entry alone cannot trigger a bump.

We rejected Nx graph traversal because implicit edges include relationships that do not require a release.

---

<a id="01M7DBRA91K5CG1Y1FKGKQMMC4"></a>

### Publish selected crates together per workspace

| Type        | Decision                                                  |
| ----------- | --------------------------------------------------------- |
| ID          | ADR-BATCHED-PUBLISH                                       |
| Status      | Accepted                                                  |
| Enforcement | behavioral                                                |
| Justifies   | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Batch selected crates by release group, workspace, and registry. Let Cargo order each batch. Without batching, publish one crate per call.

We rejected independent uploads because a dependency can still be absent from the registry when a dependent is checked.

---

<a id="01M7DMCC1WYYNB0EBYZSH53KKT"></a>

### Leave registry selection to Cargo

| Type        | Decision                                                  |
| ----------- | --------------------------------------------------------- |
| ID          | ADR-PUBLISH-REGISTRY-OPTION                               |
| Status      | Accepted                                                  |
| Enforcement | behavioral                                                |
| Justifies   | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Reject the Nx registry option for Cargo publishing. Require Cargo registry settings.

We rejected translating the npm option because a registry URL does not identify a named Cargo registry.

---

<a id="01M7DS8KTYRE7ND0ZYRGPMFPTS"></a>

### Refuse ambiguous crates.io lookups

| Type        | Decision                                                  |
| ----------- | --------------------------------------------------------- |
| ID          | ADR-PUBLISH-REPLACED-CRATES-IO                            |
| Status      | Accepted                                                  |
| Enforcement | behavioral                                                |
| Justifies   | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Stop a crates.io publish when source replacement can redirect the availability check. Do not bypass the mirror.

We rejected forcing the upload to crates.io because the lookup may still query the replacement.

---

<a id="01M81H7N75PJEZC7XE5B1Z4JTR"></a>

### Ship the guide with the plugin

| Type           | Decision                                                        |
| -------------- | --------------------------------------------------------------- |
| ID             | ADR-BUNDLED-DOCS                                                |
| Status         | Accepted                                                        |
| Enforcement    | structural                                                      |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Include `PLUGIN.md` and the docs directory in the npm package. Users can read the installed version offline.

We rejected linking only to main because its options can differ from those in the installed plugin.

---

<a id="01M78FHG7FFBVZPZCQKJNXGT0P"></a>

### Gate compatibility on end-to-end runs

| Type        | Decision                                                      |
| ----------- | ------------------------------------------------------------- |
| ID          | ADR-COMPATIBILITY                                             |
| Status      | Accepted                                                      |
| Enforcement | structural                                                    |
| Justifies   | [REQ-COMPATIBILITY](setup.mara.md#01M78FHG7FES2FR7DNAAPSDVWE) |

Require the end-to-end suite to pass on both stable Cargo and 1.91.0. Extend Nx support only after a passing run on that major.

We rejected a latest-only job because it misses regressions at the minimum Cargo version.

---

<a id="01M78KFR0QP1XDDHMYRA2RTNET"></a>

### Run CI on Linux while macOS runners are scarce

| Type      | Decision                                                      |
| --------- | ------------------------------------------------------------- |
| ID        | ADR-CI-LINUX-ONLY                                             |
| Status    | Accepted                                                      |
| Justifies | [REQ-COMPATIBILITY](setup.mara.md#01M78FHG7FES2FR7DNAAPSDVWE) |
| Accepts   | [RISK-MACOS-UNVERIFIED](#01M78KFPPYBZHRM9B41K0TG46Q)          |

Use Linux runners until macOS capacity returns. Keep macOS in scope and avoid Linux assumptions.

We rejected blocking every merge on a macOS job that may never start.

---

<a id="01M78FHG7FYYRPH4D9BRH2Y94M"></a>

### Keep Rust execution on one machine in v1

| Type           | Decision                                                         |
| -------------- | ---------------------------------------------------------------- |
| ID             | ADR-SINGLE-MACHINE                                               |
| Status         | Accepted                                                         |
| Contributes to | [GOAL-FAST-FEEDBACK](product.mara.md#01M78FHG7FME1CA6KC45BJAH4E) |

Run Rust tasks on one host. Remote result caching does not imply support for distributed execution.

We rejected spreading a workspace across agents because they cannot share Cargo intermediates or coordinate local writers.

---

<a id="01M78FHG7FTPVXE53KP8PW9NR7"></a>

### Keep v1 within Cargo and Nx responsibilities

| Type           | Decision                                                        |
| -------------- | --------------------------------------------------------------- |
| ID             | ADR-V1-SCOPE                                                    |
| Status         | Accepted                                                        |
| Contributes to | [GOAL-CARGO-NATIVE](product.mara.md#01M78FHG7FRG7B5PSZD2NZ1ZAZ) |

Support Linux and macOS hosts. Leave tool installation, sandboxing, Windows, cross-built addons, wasm and non-host tests, npm publishing, migration from `@monodon/rust`, and Rust formatting through `nx format` outside v1. Only generators, release, and explicit modifying tasks may edit Cargo files.

We rejected managing a second Rust environment because it would diverge from plain Cargo and rust-analyzer.

---

<a id="01M7D7W01MEC0ER974G0K2G8M1"></a>

### Publish release candidates under next

| Type           | Decision                                                        |
| -------------- | --------------------------------------------------------------- |
| ID             | ADR-PUBLISHING-AT-1-0                                           |
| Status         | Accepted                                                        |
| Contributes to | [GOAL-ONE-MONOREPO](product.mara.md#01M78FHG7F29A0KR2HCWPTFFZ1) |

Version the plugin independently of Nx. Publish 1.0 candidates under `next` through npm Trusted Publishing for real-repository validation. Reserve `latest` for stable releases.

We rejected publishing each 0.x milestone because those milestones delivered only parts of v1.

---

<a id="01M7A67WRX56A7M56CJZ7VF326"></a>

### Describe diagnostics in words

| Type        | Decision                                                    |
| ----------- | ----------------------------------------------------------- |
| ID          | ADR-NO-ERROR-CODES                                          |
| Status      | Accepted                                                    |
| Enforcement | structural                                                  |
| Justifies   | [REQ-DIAGNOSTICS](setup.mara.md#01M78FHG7FGW9BB3M4MCE52PEG) |

Give the problem, its location, and a remedy. Keep numbered diagnostic codes out of v1.

We rejected stable codes because each code creates a public interface to maintain and document.

---

<a id="01M7DPAR45W1QX0DDQQ8535BFC"></a>

### Show reproducible commands only in verbose output

| Type        | Decision                                                          |
| ----------- | ----------------------------------------------------------------- |
| ID          | ADR-VERBOSE-COMMAND                                               |
| Status      | Accepted                                                          |
| Enforcement | behavioral                                                        |
| Justifies   | [REQ-VERBOSE-COMMAND](caching.mara.md#01M7DPAR45N7ZNQ7JRNAWTWPTQ) |

Print the full command on request. Accept that Nx can replay a verbose log on a later cache hit.

We rejected always printing checkout paths in shared logs. Hiding commands entirely would leave ambiguous Cargo retry hints.

---

<a id="01M9R9CQ8MG91WWMNJBA16HK8W"></a>

### Isolate each group's build input check

| Type        | Decision                                                            |
| ----------- | ------------------------------------------------------------------- |
| ID          | ADR-PRIVATE-BUILD-SCAN                                              |
| Status      | Accepted                                                            |
| Enforcement | Behavioral                                                          |
| Justifies   | [REQ-BUILD-INPUT-CHECK](caching.mara.md#01M7ACMK1QH5F72B0567M3WNP1) |

After Cargo finishes, run the group's build input checks in one child process
with an empty, private `NX_WORKSPACE_DATA_DIRECTORY`. The installed Nx matches
task inputs and lists recorded directories from the same scan. Each crate
keeps its own result.

Resetting the context or starting a child with shared workspace data can
reuse a scan that started before Cargo wrote a file. We accept the cost of
starting Node and reading the workspace again. Calling the native inspector
directly would tie the plugin to Nx's internal project mappings.

---

<a id="01M78FHG7FH90JZ8ESEP4R4HCJ"></a>

### Keep test selection separate from execution

| Type        | Decision                                                         |
| ----------- | ---------------------------------------------------------------- |
| ID          | ADR-TEST-SELECTOR                                                |
| Status      | Accepted                                                         |
| Enforcement | behavioral                                                       |
| Justifies   | [REQ-AFFECTED-TESTS](testing.mara.md#01M78FHG7FNTNJW0STSNNP2AF5) |
| Justifies   | [REQ-DOCTESTS](testing.mara.md#01M78FHG7FWPF1WTP90ASPYEMV)       |

Use cargo-affected only to select tests. Run them with nextest and run doctests with Cargo.

We rejected delegating the run to the selector because the plugin needs separate results for each crate.

## Risks

---

<a id="01M78KFPPYBZHRM9B41K0TG46Q"></a>

### macOS regressions can pass Linux CI

| Type      | Risk                                                          |
| --------- | ------------------------------------------------------------- |
| ID        | RISK-MACOS-UNVERIFIED                                         |
| Status    | Accepted                                                      |
| Kind      | verification-gap                                              |
| Threatens | [REQ-COMPATIBILITY](setup.mara.md#01M78FHG7FES2FR7DNAAPSDVWE) |

CI does not exercise macOS path handling, terminal environments, or the selecting test runner. Restore macOS runs when hosted runners are available.

---

<a id="01M78FHG7F7QAFW6P09CQYEPJA"></a>

### Undeclared reads can produce stale hits

| Type      | Risk                                                                  |
| --------- | --------------------------------------------------------------------- |
| ID        | RISK-UNDECLARED-INPUTS                                                |
| Status    | Accepted                                                              |
| Kind      | operational                                                           |
| Threatens | [REQ-BUILD-SCRIPT-INPUTS](caching.mara.md#01M78FHG7FC47G6VCHVQBY6JT2) |
| Threatens | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7)      |
| Threatens | [REQ-BUILD-INPUT-CHECK](caching.mara.md#01M7ACMK1QH5F72B0567M3WNP1)   |

Build scripts, macros, and tests can read files, variables, or network data outside the key. Declare the inputs or disable caching. Dependency files cannot expose every read.

A shared Nx scan can list a directory before a build script writes a file
there. Reusing that scan can let Nx restore an old binary after the file
changes. The [private build scan](#01M9R9CQ8MG91WWMNJBA16HK8W) protects
new checks. It cannot detect files that disappear before the check or
repair existing cache entries. Declare the directory in `fileInputs`.

---

<a id="01M78FHG7F36BVH0EP3K2REH3E"></a>

### Host settings can change results without changing the cache key

| Type      | Risk                                                             |
| --------- | ---------------------------------------------------------------- |
| ID        | RISK-HOST-ENVIRONMENT                                            |
| Status    | Accepted                                                         |
| Kind      | operational                                                      |
| Threatens | [REQ-TOOLCHAIN-KEY](caching.mara.md#01M78FHG7FRC3KSSDACETE745J)  |
| Threatens | [REQ-INPUT-FILES](caching.mara.md#01M78FHG7F5EMJYNVQRAZX9C63)    |
| Threatens | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

System libraries, linkers, and native tools can differ on hosts with the same triple. Share results only across compatible environments.

To share cached results across machines, we accept that a change to local
configuration can leave a stale result in the cache. The plugin warns when
external or ignored Cargo settings can affect a build or check. It also
warns about Clippy and rustfmt files above the repository or hidden from Nx,
and about rustfmt user files outside a crate's inputs. A nested crate can
own such a file even inside the outer crate's folder. When a symlink points
to a visible file in the crate or a dependency, the plugin reads through
the link on each cache lookup and skips the warning. These warnings stay
out of the key. An explicit `CLIPPY_CONF_DIR` includes the selected
configuration in the `lint` key and suppresses the warning at graph creation.

Changing `build.rustflags` in `$CARGO_HOME/config.toml` can leave the build
key unchanged. An ignored Clippy file can leave stale lint results for
both the crate and its consumers in the same workspace.
Changing `tab_spaces` in `~/.rustfmt.toml` can do the same for
`fmt-check`. A hit can restore the earlier result and
[replay an old warning or omit a new one](setup.mara.md#error-messages-and-warnings).
Run `nx reset` after a change to clear the local cache and stop the daemon.

---

<a id="01M78FHG7FAJAK7K2EN2P4XE8C"></a>

### JS defaults can change Rust targets

| Type      | Risk                                                                   |
| --------- | ---------------------------------------------------------------------- |
| ID        | RISK-TARGET-DEFAULTS                                                   |
| Status    | Accepted                                                               |
| Kind      | operational                                                            |
| Threatens | [REQ-TARGET-DEFAULT-GUARD](targets.mara.md#01M78FHG7FV5M1E44R30RRAB5P) |

Nx merges defaults by target name. Scope JS defaults by executor and review warnings before accepting changes to Rust inputs or outputs.

---

<a id="01M78FHG7F2NTRC9DZ1NMXWY7V"></a>

### Partial feature unification can change a result

| Type      | Risk                                                                |
| --------- | ------------------------------------------------------------------- |
| ID        | RISK-HAKARI-GAPS                                                    |
| Status    | Accepted                                                            |
| Kind      | operational                                                         |
| Threatens | [REQ-STABLE-FEATURES](execution.mara.md#01M78FHG7FNYQZJD8HRKA23YRY) |

Hakari cannot unify every member or excluded dependency. Use a workspace build where a narrower selection changes features.

---

<a id="01M7DJ8QGM2WH33TJ7HBG7XRD0"></a>

### Other Cargo processes can replace outputs

| Type      | Risk                                                            |
| --------- | --------------------------------------------------------------- |
| ID        | RISK-ARTIFACT-DIR-WRITERS                                       |
| Status    | Accepted                                                        |
| Kind      | operational                                                     |
| Threatens | [REQ-CACHE-OUTPUTS](caching.mara.md#01M78FHG7FR6HKPFNAN6P607RX) |

Nx cannot order a separate Cargo process that writes the same executable. Avoid concurrent writers while Nx captures final files.

---

<a id="01M78FHG7F90XWFCQ150XBFKGM"></a>

### Old coverage increases test work

| Type      | Risk                                                  |
| --------- | ----------------------------------------------------- |
| ID        | RISK-BASELINE-DRIFT                                   |
| Status    | Accepted                                              |
| Kind      | operational                                           |
| Threatens | [REQ-BASELINE](ci.mara.md#01M78FHG7FMF300FJ3R9NCWRAZ) |

With an old baseline, a pull request can run tests for earlier changes as well as
its own. The extra work depends on which code changed and which tests cover it.

When the oldest collection exceeds `fullCollectThreshold`, `coverage-baseline`
collects the full suite by default. The threshold does not limit test selection
on pull requests. Measure both the extra tests and the cost of refreshing coverage
in your repository before tuning the threshold.

---

<a id="01M78FHG7F662HG5KVZQEN15Z3"></a>

### Upstream behavior can change across releases

| Type      | Risk                                                                 |
| --------- | -------------------------------------------------------------------- |
| ID        | RISK-UPSTREAM-CHANGES                                                |
| Status    | Accepted                                                             |
| Kind      | operational                                                          |
| Threatens | [REQ-COMPATIBILITY](setup.mara.md#01M78FHG7FES2FR7DNAAPSDVWE)        |
| Threatens | [REQ-TEST-RUNNER](testing.mara.md#01M78FHG7F7FAB8GC789E3MHB9)        |
| Threatens | [REQ-ARTIFACT-TARGETS](artifacts.mara.md#01M78FHG7FP44K4K3TDR87ZFQS) |

Nx hashing and batching, Cargo output layouts, test reports, and addon tooling can change independently. Run the integration suites before widening support.

---

<a id="01M7DBRA91P6HC1WYADGEPJJYD"></a>

### A live registry can expose different publication delays

| Type      | Risk                                                      |
| --------- | --------------------------------------------------------- |
| ID        | RISK-REGISTRY-BEHAVIOUR                                   |
| Status    | Accepted                                                  |
| Kind      | operational                                               |
| Threatens | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Local registry tests cannot guarantee crates.io indexing times or policy. Check published versions before retrying a partial release.

---

<a id="01M7G2R3TT6D60DVE2324A97BS"></a>

### Cargo can publish uncommitted changes

| Type      | Risk                                                      |
| --------- | --------------------------------------------------------- |
| ID        | RISK-UNCOMMITTED-PUBLISH                                  |
| Status    | Accepted                                                  |
| Kind      | operational                                               |
| Threatens | [REQ-RELEASE](release.mara.md#01M78FHG7F358GRCJTK5Y6AQMR) |

Cargo 1.91 can upload a dirty workspace in a repository subdirectory even without `--allow-dirty`. Publish from a clean checkout. Later failures cannot undo uploads.

---

<a id="01M7FQT51YQ82Y4SVCT9JATHDP"></a>

### Another plugin can change a key without a warning

| Type      | Risk                                                                   |
| --------- | ---------------------------------------------------------------------- |
| ID        | RISK-GUARD-HASH-PLAN                                                   |
| Status    | Accepted                                                               |
| Kind      | operational                                                            |
| Threatens | [REQ-TARGET-DEFAULT-GUARD](targets.mara.md#01M78FHG7FV5M1E44R30RRAB5P) |

The guard checks files that exist when Nx builds the graph and follows the Cargo edges nx-rust supplies. Other plugins add their own edges independently. A named input read only through one of those edges can still narrow a task's key. Nx Cloud's observed inputs can also differ from the declared plan.

The output check resolves declared paths for target options and named configurations. Command-line overrides can select other paths. Keep exclusions away from Cargo output folders.

---

<a id="01M78FHG7F2Q33HWV789RWB7T7"></a>

### Addon tooling can change how crates link

| Type      | Risk                                                                 |
| --------- | -------------------------------------------------------------------- |
| ID        | RISK-NAPI-TOOLING                                                    |
| Status    | Accepted                                                             |
| Kind      | operational                                                          |
| Threatens | [REQ-ARTIFACT-TARGETS](artifacts.mara.md#01M78FHG7FP44K4K3TDR87ZFQS) |

Type generation relies on CLI exports and build script variables that can change across releases. Plain Rust tests also depend on how napi-sys resolves Node symbols. Check both addon output and test linking when upgrading.

---

<a id="01M78FHG7F5EH60R4TW2E645EW"></a>

### Runtime coverage misses compile-time dependencies

| Type      | Risk                                                               |
| --------- | ------------------------------------------------------------------ |
| ID        | RISK-CARGO-AFFECTED                                                |
| Status    | Accepted                                                           |
| Kind      | operational                                                        |
| Threatens | [REQ-SELECTION-SAFETY](testing.mara.md#01M78FHG7F81B81DHEYS6QEQVS) |

A changed macro or constant can affect another crate without leaving runtime coverage there. Declare files read by build scripts and run the full suite on main.

---

<a id="01M9R9PM2PFZW7CSC20DJZ463R"></a>

### A runtime input can miss a change to Cargo's environment

| Type      | Risk                                                             |
| --------- | ---------------------------------------------------------------- |
| ID        | RISK-RUNTIME-INPUT-LOSS                                          |
| Status    | Retired                                                          |
| Kind      | Operational                                                      |
| Threatens | [REQ-ENV-ALLOWLIST](caching.mara.md#01M78FHG7FB30V9FZNFF0TFHC1)  |
| Threatens | [GOAL-TRUSTED-CACHE](product.mara.md#01M78FHG7F44E8BAFK3ZZJRQT7) |

Dash can omit a Cargo profile name such as `CARGO_PROFILE_DÉV_OPT_LEVEL` from the environment it gives awk. The key now includes these names and their values separately. Nx hashes the values alone, so the toolchain command also prints a digest of the names.

A shell killed before it prints anything can still give Nx an empty result. The executor checks that each plugin command recorded completion after emitting a nonempty result. If one did not, the task fails before it can store a success. If a probe fails without access to `/dev/urandom`, it can use the random command ID even where PIDs repeat.

---

<a id="01MAN6DKHBVS8TXYXMRV3TC7DC"></a>

### Collect everything where an update leaves whole crates to run

| Type        | Decision                                              |
| ----------- | ----------------------------------------------------- |
| ID          | ADR-FULL-BASELINE-COLLECTION                          |
| Status      | Accepted                                              |
| Enforcement | Behavioral                                            |
| Justifies   | [REQ-BASELINE](ci.mara.md#01M78FHG7FMF300FJ3R9NCWRAZ) |

`collect --diff` keeps tests that it does not select at the commit of their last collection, and affected runs compare with the oldest one. Apply the widening rules of the test runs to the changes committed since the collections that `--diff` keeps. Collect everything where these rules take a whole crate or the full suite.

Check before `--diff` to save a collection that cannot help, and again after it, because only the stored coverage shows whether a new file gained any. Expect none for a deleted file whose tests are all due, or for a file that a collection already held without coverage. The prediction can ask for a full collection that `--diff` would have made unnecessary, as where a new test reaches such a file, or where `--diff` would drop the last test of an old commit because that test is gone. We accept that cost, because the other error runs both collections.

Ignore what a full collection does not change: uncommitted files, crates with `affectedTests = false` and crates without any coverage. A file that never has coverage therefore causes one full collection for each change, not one for each update.

Keep the earlier baseline until this full collection succeeds, because its data is valid and only its range is wide. With `diffOnly`, run `--diff` and warn, so that new tests still gain coverage.

We rejected a list of files such as manifests in the target, because it would drift from the rules of the test runs. We rejected leaving it to cargo-affected's fingerprint, which skips the `metadata` tables of manifests and other inputs of the tests. We rejected counting a change that makes only the integration tests of a binary's own crate run: without `executableCoverage`, nearly every change to such a crate would then collect everything. For the same reason, leave out the tests that a `[[workspace.metadata.affected.rule]]` of the repository selects, even where its filterset names a whole crate.

Read only rows of commits that the repository holds, as cargo-affected does. Compare committed files alone after `--diff`, because a test can leave files behind. Fail where another process keeps a `-wal` file open, since the baseline can then be neither checked nor saved.

---

<a id="01MAP0X9EGYYRN391NG3FNAZ60"></a>

### Ignore comments of the root manifest in the coverage selection

| Type        | Decision              |
| ----------- | --------------------- |
| ID          | ADR-MANIFEST-COMMENTS |
| Status      | Accepted              |
| Enforcement | Behavioral            |

The workspace's root `Cargo.toml` is an input of every test, because Cargo reads it. Where only its comment lines and blank lines differ from those at every collection of the baseline, Cargo builds the same tests, so the change makes neither affected runs take whole crates nor `coverage-baseline` collect everything. Compare the text of the other lines.

Limit this to a manifest that is not also a package. A package's files are inputs of its own tests without a declaration, so one of them can read the text. A test that reads the text of the root manifest must declare it in `fileInputs`, as for every other file outside its crate, and a declared manifest still runs all tests. If git cannot read either version, count the manifest as changed. Do the same for one with a multi-line string, where a line that starts with `#` can be data.

This only helps where cargo-affected still accepts the baseline. Its fingerprint holds the text of each manifest without the `metadata` tables, so a comment elsewhere makes the baseline unusable and the full suite runs.

We rejected comparing parsed values, which would also cover comments behind a value and other layout. The parser of the plugin rounds times and reads some strings in another way than Cargo, so a changed value could look equal. We rejected ignoring changed values under `metadata`, because the plugin and other tools read options of the tests there. We rejected ignoring comments in Rust sources and other inputs, which cargo-affected or the tests can tell apart.
