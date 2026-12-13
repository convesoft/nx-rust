import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  expectStatus,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  inFixture,
  runNx,
  withTargetDefaults,
} from "./harness";

function buildFixture(probe: string, profile = "custom") {
  const workspace = FixtureWorkspace.create("subfolder-workspace", {
    "rust/Cargo.toml": (text) => `${text}\n[profile."${profile}"]\ninherits = "dev"\n`,
    "rust/crates/api/build.rs": (text) =>
      text?.replace(
        "fn main() {",
        `fn main() {
    println!("cargo::rustc-env=LEVEL={}", std::env::var("OPT_LEVEL").unwrap());`,
      ) ?? null,
    "rust/crates/api/src/main.rs": 'fn main() { println!("{}", env!("LEVEL")); }',
  });
  const bin = workspace.cargo.binDirectory;
  // A shell wrapper around Cargo itself can drop the name too.
  rmSync(join(bin, "cargo"));
  symlinkSync(workspace.cargo.realCargo, join(bin, "cargo"));
  writeFileSync(
    join(bin, "sh"),
    `#!/bin/sh
case "$2" in
  *"rustc -Vv"*)
    echo probe > "$0.seen"
    ${probe}
    ;;
esac
exec /bin/sh "$@"
`,
    { mode: 0o755 },
  );
  const binary = join(workspace.root, "rust/target", profile, "api");
  async function build(level: string, name = profile, args: string[] = []) {
    rmSync(binary, { force: true });
    rmSync(join(bin, "sh.seen"), { force: true });
    const result = await runNx(workspace, ["run", "api:build", `--profile=${profile}`, ...args], {
      [`CARGO_PROFILE_${name.toUpperCase()}_OPT_LEVEL`]: level,
    });
    expect(existsSync(join(bin, "sh.seen"))).toBe(true);
    return result;
  }
  async function restored(level: string, name = profile) {
    const { status, output } = await build(level, name);
    if (status !== 0) throw new Error(output);
    const run: { tasks: { taskId: string; hash: string; cacheStatus: string }[] } = JSON.parse(
      readFileSync(join(workspace.root, ".nx/cache/run.json"), "utf8"),
    );
    const task = run.tasks.find((t) => t.taskId === "api:build");
    if (!task) throw new Error(output);
    return {
      hash: task.hash,
      cache: task.cacheStatus,
      level: execFileSync(binary, { encoding: "utf8" }).trim(),
    };
  }
  return { workspace, build, restored, binary };
}

// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "cannot store a success when the toolchain shell dies before writing anything",
  async () => {
    const { workspace, build, binary } = buildFixture('kill -KILL "$$"');
    try {
      for (const level of ["2", "3"]) {
        const result = await build(level);
        expectStatus(result, 1);
        expect(result.output).toContain("api:build: a runtime input did not finish");
        expect(existsSync(binary)).toBe(false);
      }
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "misses even with fixed process IDs and no awk, random device or date",
  async () => {
    // Simulate fresh PID namespaces without requiring Linux or user namespaces in CI.
    const { workspace, restored } = buildFixture(String.raw`
    command=$(printf %s "$2" | sed 's|/dev/urandom|/dev/null|g; s/\$\$/2/g; s/\$PPID/1/g')
    exec /bin/sh -c "awk() { return 1; }; od() { return 1; }; date() { return 1; }; $command"`);
    try {
      const first = await restored("2");
      const next = await restored("3");
      expect([first.level, next.level]).toEqual(["2", "3"]);
      expect(next.hash).not.toBe(first.hash);
      expect((await restored("3")).hash).not.toBe(next.hash);
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-ENV-ALLOWLIST
it.each(["dév", "custom"])(
  "restores only the requested optimization level for %s",
  async (profile) => {
    // Reproduce dash's loss of the non-identifier even on hosts where sh is bash.
    const { workspace, restored } = buildFixture(
      'exec env -u CARGO_PROFILE_DÉV_OPT_LEVEL -u CARGO_PROFILE_TÉST_OPT_LEVEL /bin/sh "$@"',
      profile,
    );
    try {
      const first = await restored("2");
      const next = await restored("3");
      expect([first.level, next.level]).toEqual(["2", "3"]);
      expect(next.hash).not.toBe(first.hash);
      expect(await restored("3")).toEqual({ ...next, cache: "local-cache-hit" });
      // Nx hashes an env input's value. A different name with the same value
      // must leave this profile at the level it inherits from dev.
      const renamed = await restored("3", "tést");
      expect(renamed.level).toBe("0");
      expect(renamed.hash).not.toBe(next.hash);
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "cannot restore a stale binary when the shell dies on a deferred batch rehash",
  async () => {
    const { workspace, restored, build, binary } = buildFixture(`
    if [ "$API_PROBE" = yes ] && [ ! -e "$0.healthy" ]; then
      if [ "$CARGO_PROFILE_CUSTOM_OPT_LEVEL" = 3 ] || [ -e "$0.$NX_RUST_COMMAND_ID" ]; then
        kill -KILL "$$"
      fi
      touch "$0.$NX_RUST_COMMAND_ID"
    fi`);
    try {
      const config = join(workspace.root, "nx.json");
      writeFileSync(
        config,
        withTargetDefaults({ build: { dependsOn: ["...", "^build"] } })(
          readFileSync(config, "utf8"),
        ),
      );
      writeFileSync(join(workspace.root, "rust/crates/api/.env"), "API_PROBE=yes\n");
      const first = await restored("2");
      expect(first.level).toBe("2");
      const deps = await runNx(
        workspace,
        ["run-many", "-t", "build", "-p", "model", "testkit", "codegen"],
        {
          CARGO_PROFILE_CUSTOM_OPT_LEVEL: "3",
        },
      );
      if (deps.status !== 0) throw new Error(deps.output);
      const next = await build("3");
      expectStatus(next, 1);
      expect(next.output).toContain("api:build: a runtime input did not finish");
      expect(existsSync(binary)).toBe(false);
      const skipped = await build("3", "custom", ["--skip-nx-cache"]);
      if (skipped.status !== 0) throw new Error(skipped.output);
      expect(execFileSync(binary, { encoding: "utf8" }).trim()).toBe("3");
      expectStatus(await build("3"), 1);
      expect(await restored("2")).toEqual({ ...first, cache: "local-cache-hit" });

      writeFileSync(join(workspace.cargo.binDirectory, "sh.healthy"), "");
      const healthy = await restored("3");
      expect(healthy).toMatchObject({ level: "3", cache: "cache-miss" });
      expect(await restored("3")).toEqual({ ...healthy, cache: "local-cache-hit" });
    } finally {
      workspace.remove();
    }
  },
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "refuses an unchecked rehash if another hook forces batching",
  () =>
    inFixture(
      "subfolder-workspace",
      {
        "nx.json": (text) => {
          const config = JSON.parse(text ?? "{}");
          config.plugins.push("./force-batch.cjs");
          config.targetDefaults = { build: { dependsOn: ["...", "^build"] } };
          return JSON.stringify(config);
        },
        "force-batch.cjs":
          'exports.name = "force-batch"; exports.preTasksExecution = () => { process.env.NX_BATCH_MODE = "true"; };',
      },
      async (workspace) => {
        const run = await runNx(workspace, ["run", "api:build", "--batch"]);
        if (run.status !== 1) throw new Error(run.output);
        expect(run.output).toContain("api:build: Nx can recompute");
        expect(run.output).toContain("--batch=false");
      },
    ),
  HARNESS_TIMEOUT,
);

// @mara verifies REQ-TOOLCHAIN-KEY
it(
  "rejects a probe from a graph whose recording format the executor cannot read",
  () =>
    inFixture(
      "subfolder-workspace",
      {
        "nx.json": withTargetDefaults({
          build: { inputs: ["...", { runtime: "nx_rust_input=unknown; echo ok" }] },
        }),
      },
      async (workspace) => {
        const run = await runNx(workspace, ["run", "api:build"]);
        expectStatus(run, 1);
        expect(run.output).toContain("api:build: a runtime input did not finish");
      },
    ),
  HARNESS_TIMEOUT,
);
