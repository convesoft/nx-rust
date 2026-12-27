# Agent instructions

**IMPORTANT**: this project tracks its work with zban. If your instructions already
contain the zban workflow guide (it starts with `# zban workflow`), for example from
the zban MCP server, follow it and use the zban tools. Otherwise, before anything
else, run `zban prime` and follow its output.

Use the zban and Mara MCP servers when your client has them configured (pointed
at `@convesoft/mara` 0.4). In a worktree, pass `directory` (zban) and `project`
(Mara) on every MCP call, or start the session in that worktree. Without MCP,
use `zban` on your `PATH` (or `pnpm zban`) and `pnpm mara` (installed as a
devDependency; run `pnpm mara prime` for its workflow guide). The rules below
add to the guide.

## Project

nx-rust (`@convesoft/nx-rust`) is an Nx plugin that makes Cargo workspaces
first-class Nx projects while Cargo stays the build tool. It is written first
for Nx monorepos that mix JS/TS and Rust. Mara records the product contracts.
Milestones 0.1 to 0.5 landed on `main`. Release candidates for 1.0 ship on npm
under `next` (`ADR-PUBLISHING-AT-1-0`). Real-repository validation remains.

The principles every change has to respect:

- Cargo is the source of truth. Projects, targets and dependencies come from
  `cargo metadata`, never from per-crate Nx files (`GOAL-CARGO-NATIVE`).
- Plain `cargo` and rust-analyzer behave as they would without the plugin
  (`REQ-CARGO-UNCHANGED`).
- Nx caches task results and final artifacts only, never Cargo's build
  directory (`ADR-RESULTS-ONLY-CACHE`).
- Cache correctness over cache ambition: running more than a cache key promises
  is fine, running less is not (`GOAL-TRUSTED-CACHE`).

## Where things live

| Path                     | Owns                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `nx-rust/`               | The plugin package, published as `@convesoft/nx-rust`                                |
| `nx-rust/src/`           | The implementation                                                                   |
| `nx-rust/docs/*.mara.md` | User guide, goals, requirements, decisions and risks                                 |
| `nx-rust-e2e/`           | End-to-end tests, which install the built plugin from a local registry               |
| `tools/scripts/`         | The local registry scripts the end-to-end tests use                                  |
| `.mara/`                 | Mara schema, rules and policies. Do not change these as a side effect of other work. |
| `.zban/`                 | This repository's backlog, in zban's issue format                                    |

## Knowledge versus backlog

- Keep durable intent in Mara. Record work, task-specific notes and actual
  check results in zban. Cite IDs such as `REQ-INPUT-FILES` instead of copying
  the contract into an issue.
- Update Mara before changing a product decision. After a spike, revise the
  affected requirements, decisions or risks and record the run in the issue.
- Read cited items with Mara MCP `get` or `pnpm mara get <ID>`. Follow
  `pnpm mara relation list <ID>` for context. For historical IDs removed in
  the four-type migration, consult git history and ground on the current files.

## Working on an issue

The zban guide covers finding, starting, updating and closing issues. In this
repository, also:

- Read the Mara items an issue cites before writing code.
- Set an issue `done` only when its `Done when` checks actually pass, apart from
  CI on its own pull request (next rule), and name the checks you ran in
  `## Summary of Changes`.
- If the only check left is CI on the issue's own pull request, tick it, close
  the issue in that pull request and say in `## Summary of Changes` that CI on
  the pull request covers it. If CI fails, fix it in the same pull request.
- Create issues only with `zban create` or the `create_issue` tool, which
  generate an ID that is unused in `.zban/` and `.zban/archive/`. Never choose
  an ID yourself.
- Keep to one issue per pull request: file newly discovered work as a new issue
  with `--discovered-from` rather than widening the current one.

## Scope

`ADR-V1-SCOPE` and `ADR-SINGLE-MACHINE` list what v1 excludes: installing
toolchains or tools, hermetic or sandboxed builds, Windows hosts, writing Cargo
manifests outside generators and release, cross-compiling Node addons, wasm
tests, tests on triples other than the host, npm publishing, migration from
`@monodon/rust`, formatting Rust through `nx format` and distributed execution.
Do not add such capabilities, even when similar plugins have them.
If something seems necessary, propose a draft requirement and decision in Mara and ask
the user before implementing it.

## Mara

Start at the repository root. Check `pnpm mara query list` for the views.
Pass one repository-relative file or directory to `file-grounding`. If it
returns nothing, try the parent directory and then `pnpm mara search <term>`.
Use `grounding` for a requirement or decision. For a goal use `get` and
`relation list`. Read the items behind the returned IDs before editing.

```sh
pnpm mara --no-daemon query view file-grounding --input path=nx-rust/src/graph/inputs.ts
pnpm mara --no-daemon query view grounding --id REQ-INPUT-FILES
pnpm mara --no-daemon query view enforcement-map --limit 100
pnpm mara --no-daemon query execute enforcement-links --id REQ-INPUT-FILES
```

On a new machine, or after a pin in `.mara/config.toml` changes, run
`pnpm mara code add <language>` once each for `typescript`, `javascript` and
`yaml`. It caches the pinned grammar. Without it, `project validate` fails with
`unavailable-grammar`.

Inspect `pnpm mara schema get <name>` before choosing a type or relation.
Create items with `pnpm mara item create`, or separate handwritten items with
`---` and run `pnpm mara project fix`. Never invent, change or reuse a MID.

- A goal (`GOAL`) names a durable outcome or priority.
- A requirement (`REQ`) states an observable contract. Give it an accepted
  basis, such as a `Contributes to` link to a goal.
- A decision (`ADR`) records a choice, its limits and why an alternative lost.
  Use `Justifies` to connect it to requirements. Omit `Enforcement` for a
  pure scope or tradeoff decision.
- A risk (`RISK`) names an active failure mode. Link it with `Threatens` to
  an accepted goal, requirement or decision. Use `Kind: operational` for
  ordinary risks.

Keep open questions in drafts. Accept an item once agreed and its required
checks are linked. Accepted items need accepted targets for strict relations.
Retire a superseded item and redirect its incoming strict links.

Place each marker on its own comment line above the relevant declaration.
Use `// @mara implements REQ-INPUT-FILES` at a production boundary,
`// @mara verifies REQ-INPUT-FILES` on a test, and
`# @mara enforces ADR-COMPATIBILITY` on a CI gate. Configure each marked
file family in `.mara/config.toml`.

Every accepted requirement and every decision with `Enforcement: behavioral`
needs a test or a structural check. Use `Enforcement: structural` when a
type, visibility boundary, lint or CI gate must enforce the rule. Only
`@mara enforces` satisfies that constraint. Implementation links give
context only. For an intentional gap, an accepted `Kind: verification-gap`
risk must threaten the item and a separate accepted decision must link to
the risk with `Accepts`. Review exceptions in `enforcement-map`.

## Documentation layout

Open each topic with user guidance, examples and tables. Keep observable
contracts under `## Requirements`. Put goals in `product.mara.md` and
decisions and risks in `decisions.mara.md`. Keep `verification.mara.md`
as a guide to running and locating checks. Tests own the assertions.

List new user topics in `nx-rust/docs/index.mara.md` and the root `README.md`.
Keep the npm page in `nx-rust/README.md` short and use absolute links.
Run `pnpm nx format:write` and then validate Mara again. Require zero errors.

## Commands

[dev.toml](dev.toml) declares these commands, and [`dev`](https://github.com/convesoft/dev) runs them. Change it with `/set-up-project-commands`. Run `dev setup` once in a fresh worktree. On a machine without `dev`, run the commands in `dev.toml` directly, those of `needs` first.

| Command                           | Tools and environment                                                                                              | Duration                               | Tests run                                                            | Report format and path if any                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| `dev build`                       | Writes the plugin to `dist/nx-rust`.                                                                               | 3 s                                    | None.                                                                | None.                                                    |
| `dev test`                        | The unit suite. Needs Cargo. Tests of optional Cargo tools skip without them.                                      | 4 min                                  | 1,288 Vitest cases. The optional tools and zsh decide how many skip. | `dist/vitest/nx-rust.json`                               |
| `dev test FILE...`                | The unit test files whose path below `nx-rust` contains an argument, such as `graph.spec` or `test/graph.spec.ts`. | 19 s for `graph.spec` and `cache-keys` | Those of the files.                                                  | `dist/vitest/nx-rust.json`                               |
| `dev check`                       | Build, lint, types and formatting.                                                                                 | 4 s                                    | None.                                                                | None.                                                    |
| `dev check --variant assumptions` | Mara schema and project validation, and `zban check`. Needs the [pinned grammars](#mara).                          | 2 s                                    | None.                                                                | None.                                                    |
| `dev verify nx-rust`              | The built plugin through the real Nx CLI and Cargo. Runs `dev build` first. Needs a host linker.                   | 8 s                                    | Four feature drives.                                                 | `report.json` in the directory printed after `Evidence`. |
| `dev verify e2e`                  | The end-to-end suite, which installs the plugin from a local registry.                                             | 36 s                                   | 23 Vitest cases.                                                     | `dist/vitest/nx-rust-e2e.json`                           |
| `dev checks`                      | `dev check`, `dev check --variant assumptions` and `dev test`: what every change needs before it is done.          | 4 min                                  | Those of `dev test`.                                                 | `dist/vitest/nx-rust.json`                               |

Durations are uncached runs on a 32-thread machine. Nx replays the result of an unchanged build, test, check or end-to-end run. Set `NX_SKIP_NX_CACHE=true` to force a fresh one.

## Verification

- Drive the built plugin with [verify-nx-rust](.agents/skills/verify-nx-rust/SKILL.md) after a change to project discovery, cached artifacts, task batching or Rust test execution.
- Run `dev verify e2e` when behavior of the built plugin changed, and never at the same time as `dev test`.
- For changed paths, `pnpm mara --no-daemon query view affected-tests --input path=<path>` lists the files that carry `@mara verifies` for the contracts of those paths.
- When a change moves or removes tests or markers, compare the revisions with the `verification-changes` and `test-changes` views.
- CI fails when a test that an accepted contract names with `@mara verifies` was skipped, failed or did not run, or when the marker belongs to no test ([Check the tests of every contract](nx-rust/docs/verification.mara.md#check-the-tests-of-every-contract)). Put the marker directly above a call of `it` or `test`: Mara also counts one inside a test's body for that test. To check the same locally, run `dev test` and then `dev verify e2e` on the current source, then `node tools/scripts/contract-tests.mts`. It reads the reports of both suites. A run of `dev test FILE...` replaces the unit report, and a missing optional Cargo tool leaves tests skipped, so both make it fail.

## TypeScript and Nx

- The workspace uses pnpm and Nx 24. The plugin is a CommonJS package built with
  `@nx/js:tsc`.
- The plugin supports Nx 24 and Cargo 1.91 and later, on Linux and macOS
  (`REQ-COMPATIBILITY`). A later Nx major counts as supported only once the
  end-to-end suite has passed on it. Check claims about Nx against the
  installed `nx` package, not from memory.
- CI runs on Linux only for the moment (`ADR-CI-LINUX-ONLY`). Do not add macOS
  jobs to a workflow until the user says the runners are usable again, and do
  not write code that assumes Linux.
- Before reporting work as done, run `dev checks`. Run `dev verify e2e` when
  behaviour of the built plugin changed. Report which checks ran.
- Run Nx as `pnpm nx <command>`; `pnpm exec` is not needed. Formatting goes
  through Nx as well: `nx format:check` and `nx format:write` run oxfmt, and
  without `--all` they cover only the files you changed. Do not add package
  scripts that call oxfmt directly.
- Link tests to the requirements and decisions they check. Prefer a real
  `cargo`, the real Nx hasher and fixture workspaces over mocks for those
  checks (`verification.mara.md`).

### Running checks

For a quick check with the built plugin, real Nx and Cargo, use [verify-nx-rust](.agents/skills/verify-nx-rust/SKILL.md).

- Run the unit suite and the end-to-end suite one after the other, never both
  at once. Agents often share one machine, and two suites together can run it
  out of memory.
- To run the end-to-end suite on another Cargo version, such as the minimum
  1.91, use a private rustup home, and never run `rustup default`: other
  checkouts on the machine depend on it. The test harness drops
  `RUSTUP_TOOLCHAIN` but passes `RUSTUP_HOME` through:

  ```sh
  rh=$(mktemp -d "$TMPDIR/rustup-191.XXXX")
  mkdir "$rh/downloads" "$rh/tmp"
  ln -s ~/.rustup/toolchains "$rh/toolchains"
  ln -s ~/.rustup/update-hashes "$rh/update-hashes"
  printf 'version = "12"\ndefault_toolchain = "1.91.0-x86_64-unknown-linux-gnu"\n' \
    > "$rh/settings.toml"
  RUSTUP_HOME=$rh pnpm nx e2e nx-rust-e2e --skip-nx-cache
  rm -r "$rh"
  ```

  Use `--skip-nx-cache` to force a fresh run on the chosen toolchain. The
  `rustToolchains` input in `nx.json` also records Cargo versions.

- If you give an Nx command in a checkout its own `NX_CACHE_DIRECTORY`, set
  `NX_DAEMON=false` with it, or use the same value for every Nx command in that
  checkout. Otherwise the command and the daemon write to different task
  databases, and the run exits 1 with `FOREIGN KEY constraint failed` although
  every task succeeded. If that error appears once after successful tasks,
  rerun once.
- The test harness runs fixture commands as CI does. A test that sets `CI`,
  `GITHUB_ACTIONS` or AI-agent variables itself must also pass when run as CI
  runs it, before you report it done:
  `env -u CLAUDECODE -u CLAUDE_CODE -u AI_AGENT -u CODEX_THREAD_ID CI=true GITHUB_ACTIONS=true pnpm nx test nx-rust -- <file>`.

## Delegation

Defaults for the children that this project's threads start, under the names `orchestrator_capabilities` lists. A model or reasoning level named in the request overrides them. Keep three different models in the reviewer, second opinion and fallback rows, and different vendors in the first two.

| Child                   | Provider and model          | Reasoning level |
| ----------------------- | --------------------------- | --------------- |
| Worker                  | Claude `claude-opus-5-6`    | `medium`        |
| Reviewer                | Codex `gpt-6.3-astra`       | `high`          |
| Explorer (read-only)    | Claude `claude-sonnet-5-6`  | `low`           |
| Second opinion or judge | Antigravity `gemini-4-neon` | `high`          |
| Fallback                | Claude `claude-fable-5-2`   | `medium`        |

## Git & hand-in

Use Conventional Commits without a scope (`<type>: <imperative summary>`), and add a
`Refs: nxr-xxxxxx` footer naming the issue(s) involved. Mark breaking changes
with `!`. Commit changed issue files, including moves into `.zban/archive/`,
together with the work they describe.

Default hand-in: a pull request to `main` that merges by squash auto-merge. You may push your issue branch, open its pull request and enable auto-merge without asking. Follow each pull request through merge.

1. Cut one branch per issue from `origin/main`.
2. When the checks for the change pass, push and open the pull request.
3. Get an independent review of the pushed head, by the reviewer in [Delegation](#delegation). Review against the issue, the Mara items it names and this file. Report only defects with a concrete impact.
4. When the review clears the change, enable squash auto-merge for the reviewed commit (`gh pr merge --auto --squash --match-head-commit <reviewed-sha>`). If the head has moved, get the new one reviewed first. GitHub merges it when both required checks pass, even if the branch is behind `main`.

- Every pushed head gets a review, as in step 3. Exempt: a pull request that changes only `.zban/`, and a merge of `main` without conflicts into a head that was already reviewed.
- Sensitive paths, where any change gets `thermo-nuclear-review`: `.github/workflows/`, `.github/actions/`, `nx-rust/src/graph/`, `nx-rust/src/release/` and `nx-rust/src/executors/release-publish/`.
- Disable auto-merge before you push an edit, and when a required check fails or the branch conflicts. After an edit, repeat steps 2 to 4 for the new head.
- Merge `main` into your branch only to resolve a conflict or to use a change from it. A merge without conflicts needs no new local checks or review: enable auto-merge for the merge commit. After you resolve a conflict, repeat steps 2 to 4.
- Never amend or force-push a pushed branch. Never bypass required checks. Auto-merge covers pull requests only: publish a release only when the user asks.
- Temporary files: never hard-code `/tmp`. Use `$TMPDIR` when it is writable and disk-backed, otherwise `$HOME/.tmp` with mode `0700`. Create scratch directories with `mktemp -d "$TMPDIR/agent.XXXXXXXX"` and remove your own files when done.

Pull requests are squash-merged, one issue per pull request, and only once CI
is green. The title follows the commit format above and becomes the commit
subject on `main`. The description becomes the commit body: fill in
`.github/pull_request_template.md`. Say what changed and why, tick only the
checks you actually ran, link follow-up issues under known limitations, and
complete the `Refs:` footer. Write each paragraph of the description on a
single line: GitHub wraps the squash commit body itself, and manual line breaks
leave it ragged.

GitHub enforces this on `main`, for administrators too: it takes only squash
merges of pull requests on which both required checks passed, and no direct
push. The required checks are the jobs named `Build, lint, test and format` and
`End-to-end tests` in `.github/workflows/ci.yml`, so renaming either, or adding
a job that must pass, means changing the branch protection as well. The
build/lint/format job and the sharded unit-test jobs run behind `Build, lint,
test and format`, which also checks the contracts' tests, and the end-to-end jobs for each toolchain run
behind `End-to-end tests`; none of those underlying jobs is a required check
itself.
