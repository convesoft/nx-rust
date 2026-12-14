import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureWorkspace, HARNESS_TIMEOUT, runNx } from "./harness";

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

// @mara verifies REQ-ENV-ALLOWLIST
it.each(["custom"])(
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
