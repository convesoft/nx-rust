import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  cargoHakariFolder,
  composed,
  type Env,
  expectStatus,
  type FileChanges,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  hakariWorkspace,
  packageSpec,
  pathWith,
  runNx,
  StubHakari,
  taskCalls,
  testEnvironment,
  testHost,
  type ThirdPartyRepository,
  thirdPartyRepository,
} from "./harness";

// Runtime checks for hakari and cargo, including lockfile checks under hakari, with a
// real cargo and real Nx runs in
// a workspace whose third-party crate x comes from a git repository on disk
// (`hakariWorkspace` in the harness). The crates' tasks depend on
// hakari-check, which runs a stub cargo-hakari that succeeds wherever the
// drift check is not the point; the drift cases need the real cargo-hakari
// and skip without it.

const host = testHost();
const musl = "x86_64-unknown-linux-musl";
/** Whether the toolchain of the tests' environment has the standard library of `musl`. */
const muslInstalled = (() => {
  const sysroot = spawnSync("rustc", ["--print", "sysroot"], {
    env: testEnvironment(),
    encoding: "utf8",
  }).stdout?.trim();
  return sysroot !== undefined && existsSync(join(sysroot, "lib", "rustlib", musl));
})();
if (!muslInstalled) {
  // eslint-disable-next-line no-console
  console.warn(
    `hakari-runs.spec.ts: the toolchain has no ${musl} target, so the case of a non-host triple skips.`,
  );
}
let repository: ThirdPartyRepository;
let stub: StubHakari;

beforeAll(() => {
  repository = thirdPartyRepository();
  stub = new StubHakari();
});

afterAll(() => {
  repository?.remove();
  stub?.remove();
});

/** How Nx marks a task that it restored from the cache. */
const hit = String.raw`\[(local cache|existing outputs match the cache, left as is)\]`;

function restored(output: string, task: string): boolean {
  return new RegExp(`nx run ${task}\\s+${hit}`).test(output);
}

/** A copy of the fixture with the hakari workspace in `hakari/`, its lockfile generated. */
function hakariCopy(changes: FileChanges = {}): FixtureWorkspace {
  const workspace = FixtureWorkspace.create(
    "subfolder-workspace",
    composed(hakariWorkspace("hakari", repository, host), changes),
  );
  try {
    cargo(workspace, "generate-lockfile");
  } catch (error) {
    workspace.remove();
    throw error;
  }
  return workspace;
}

function cargo(workspace: FixtureWorkspace, ...args: string[]): string {
  return execFileSync("cargo", args, {
    cwd: join(workspace.root, "hakari"),
    env: testEnvironment(),
    encoding: "utf8",
    stdio: "pipe",
  });
}

/** Runs Nx with `hakari` on PATH, the stub's unless a test gives another, after forgetting the logged calls. */
async function nx(
  workspace: FixtureWorkspace,
  args: string[],
  extra: Env = {},
): Promise<{ status: number | null; output: string }> {
  workspace.cargo.clear();
  return runNx(workspace, args, { PATH: pathWith(stub.folder), ...extra });
}

/** The cargo calls of the crates' tasks in `hakari/`, each as its arguments with the crates' specifications as names. */
function ran(workspace: FixtureWorkspace): string[] {
  const specs = new Map(
    ["a", "b", "workspace-hack"].map((name) => [packageSpec(workspace.root, "hakari", name), name]),
  );
  return taskCalls(workspace)
    .filter((call) => call.cwd === "hakari" && call.args[0] !== "hakari")
    .map((call) => call.args.map((arg) => specs.get(arg) ?? arg).join(" "));
}

/** What a's executable prints: the features of x that it was compiled with. */
function features(workspace: FixtureWorkspace, triple?: string): string {
  return execFileSync(
    join(
      workspace.root,
      "hakari",
      "target",
      ...(triple === undefined ? [] : [triple]),
      "debug",
      "a",
    ),
    { encoding: "utf8" },
  ).trim();
}

/**
 * The modification times of the compiled units of x and of a's binary in
 * cargo's build directory, wherever the cargo version's layout puts them.
 */
function unitTimes(workspace: FixtureWorkspace): Record<string, number> {
  const report = JSON.parse(cargo(workspace, "metadata", "--format-version", "1", "--no-deps")) as {
    target_directory: string;
    build_directory?: string;
  };
  const times: Record<string, number> = {};
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (
        /^libx-[0-9a-f]+\.rlib$/.test(entry.name) ||
        /(\/deps\/a-[0-9a-f]+|\/build\/a\/[0-9a-f]+\/out\/a)$/.test(path)
      ) {
        times[path] = statSync(path).mtimeMs;
      }
    }
  };
  walk(join(report.build_directory ?? report.target_directory, "debug"));
  return times;
}

describe("the hakari strategy in runs", () => {
  it(
    "builds only the selected crates, and a second selection compiles neither the shared crate nor a again, with the same features and hash",
    async () => {
      const workspace = hakariCopy();
      try {
        const first = await nx(workspace, ["run-many", "-t", "build", "-p", "a"]);
        expectStatus(first, 0);
        expect(first.output).toContain("stub cargo-hakari hakari generate --diff");
        expect(first.output).toContain("stub cargo-hakari hakari manage-deps --dry-run");
        expect(ran(workspace)).toEqual(["build -p a"]);
        expect(features(workspace)).toBe("f1 f2");
        const hash = (await workspace.hashTasks(["a:build"]))["a:build"].value;
        const times = unitTimes(workspace);
        expect(
          Object.keys(times)
            .map((file) => /libx-/.test(file))
            .sort(),
        ).toEqual([false, true]);

        const second = await nx(workspace, [
          "run-many",
          "-t",
          "build",
          "-p",
          "a,b",
          "--skip-nx-cache",
        ]);
        expectStatus(second, 0);
        expect(ran(workspace)).toEqual(["build --keep-going --message-format=json -p a -p b"]);
        expect(unitTimes(workspace)).toEqual(times);
        expect(features(workspace)).toBe("f1 f2");
        expect((await workspace.hashTasks(["a:build"]))["a:build"].value).toBe(hash);
        expect(second.output).not.toMatch(/warning.*feature strategy/);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "runs a feature set given by flags one crate per cargo command, and the default features in one",
    async () => {
      // b depends on a's library, and a asks x for f3 under its feature more.
      const workspace = hakariCopy({
        "hakari/a/Cargo.toml": (manifest) =>
          `${manifest}\n[features]\nmore = ["x/f3"]\n\n[lib]\npath = "src/lib.rs"\n`,
        "hakari/a/src/lib.rs": "pub fn features() -> String {\n    x::features()\n}\n",
        "hakari/b/Cargo.toml": (manifest) =>
          (manifest ?? "").replace("[dependencies]\n", '[dependencies]\na = { path = "../a" }\n'),
        "hakari/workspace-hack/Cargo.toml": (manifest) =>
          (manifest ?? "").replace('features = ["f1", "f2"]', 'features = ["f1", "f2"]'),
      });
      try {
        for (const [flags, expected] of [
          [
            ["-c", "all-features"],
            ["check --all-targets -p a --all-features", "check --all-targets -p b --all-features"],
          ],
          [
            ["--noDefaultFeatures"],
            [
              "check --all-targets -p a --no-default-features",
              "check --all-targets -p b --no-default-features",
            ],
          ],
          [
            ["--features=a/more"],
            [
              "check --all-targets -p a --features a/more",
              "check --all-targets -p b --features a/more",
            ],
          ],
          [[], ["check --all-targets --keep-going --message-format=json -p a -p b"]],
        ] as const) {
          const run = await nx(workspace, [
            "run-many",
            "-t",
            "check",
            "-p",
            "a,b",
            "--skip-nx-cache",
            ...flags,
          ]);
          expectStatus(run, 0);
          expect(ran(workspace).sort()).toEqual([...expected].sort());
        }
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it(
    "fails a crate task without its dependency on hakari-check before cargo runs",
    async () => {
      const workspace = hakariCopy({
        "hakari/a/project.json": JSON.stringify({
          targets: {
            check: { dependsOn: [{ projects: ["directory:hakari"], target: "lockfile" }] },
          },
        }),
      });
      try {
        const run = await nx(workspace, ["run", "a:check"]);
        expectStatus(run, 1);
        expect(run.output).toContain(
          "a:check: this task does not depend on the hakari-check task of its Cargo workspace, in hakari",
        );
        expect(ran(workspace)).toEqual([]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});

const hakari = cargoHakariFolder();
if (hakari === undefined) {
  // eslint-disable-next-line no-console
  console.warn(
    "hakari-runs.spec.ts: cargo-hakari is neither on PATH nor in the Cargo home's bin, and NX_RUST_TEST_CARGO_HAKARI names no folder with it, so the drift tests skip.",
  );
}

(hakari === undefined ? describe.skip : describe)("the drift check with cargo-hakari", () => {
  const real = { PATH: pathWith(hakari ?? "") };

  // @mara verifies REQ-STABLE-FEATURES
  // @mara verifies ADR-WORKSPACE-FEATURES
  it(
    "builds and restores the same features when both Hakari checks accept a disabled hack crate",
    async () => {
      const optional = (manifest = "") =>
        manifest.replace("workspace-hack = {", "workspace-hack = { optional = true,");
      const workspace = hakariCopy({
        "hakari/a/Cargo.toml": optional,
        "hakari/b/Cargo.toml": optional,
      });
      try {
        const cwd = join(workspace.root, "hakari");
        for (const args of [
          ["generate", "--diff"],
          ["manage-deps", "--dry-run"],
        ]) {
          execFileSync("cargo", ["hakari", ...args], {
            cwd,
            env: { ...testEnvironment(), ...real },
          });
        }

        const build = ["run-many", "-t", "build", "-p"];
        const single = await nx(workspace, [...build, "a"], real);
        expectStatus(single, 0);
        const alone = features(workspace);
        const combined = await nx(workspace, [...build, "a,b", "--skip-nx-cache"], real);
        expectStatus(combined, 0);
        const together = features(workspace);

        unlinkSync(join(cwd, "target", "debug", "a"));
        const again = await nx(workspace, [...build, "a"], real);
        expectStatus(again, 0);
        expect(restored(again.output, "a:build")).toBe(true);
        expect([alone, together, features(workspace)]).toEqual(["f1 f2", "f1 f2", "f1 f2"]);
        expect(single.output).toContain("member a in hakari/a/Cargo.toml");
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );

  it.each<[string, FileChanges]>([
    [
      "b asking x for another feature",
      {
        "hakari/b/Cargo.toml": (manifest) =>
          (manifest ?? "").replace('features = ["f2"]', 'features = ["f3"]'),
      },
    ],
    [
      "a new member without the dependency on the hack crate",
      {
        "hakari/Cargo.toml": (manifest) => (manifest ?? "").replace('"b", ', '"b", "c", '),
        "hakari/c/Cargo.toml": '[package]\nname = "c"\nversion = "0.1.0"\nedition = "2024"\n',
        "hakari/c/src/lib.rs": "",
      },
    ],
  ])(
    "fails hakari-check for %s, runs no crate task and stores nothing, and after generate and manage-deps the keys differ and the tasks run",
    async (_case, changes) => {
      const workspace = hakariCopy();
      try {
        const passing = await nx(workspace, ["run-many", "-t", "check", "-p", "a,b"], real);
        expectStatus(passing, 0);
        const hashes = await workspace.hashTasks(["a:check", "b:check"]);
        for (const [file, change] of Object.entries(changes)) {
          const path = join(workspace.root, file);
          const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
          const next = typeof change === "function" ? change(current) : change;
          if (next !== null) {
            execFileSync("mkdir", ["-p", join(path, "..")]);
            writeFileSync(path, next);
          }
        }
        cargo(workspace, "update", "--workspace", "--offline");
        const stale = await nx(workspace, ["run-many", "-t", "check", "-p", "a,b"], real);
        expectStatus(stale, 1);
        expect(stale.output).toContain("hakari-check: `cargo hakari");
        expect(stale.output).toContain(
          "Run `cargo hakari generate` and `cargo hakari manage-deps`",
        );
        expect(ran(workspace)).toEqual([]);

        spawnSync("cargo", ["hakari", "generate"], {
          cwd: join(workspace.root, "hakari"),
          env: { ...testEnvironment(), ...real },
        });
        spawnSync("cargo", ["hakari", "manage-deps", "-y"], {
          cwd: join(workspace.root, "hakari"),
          env: { ...testEnvironment(), ...real },
        });
        const after = await workspace.hashTasks(["a:check", "b:check"]);
        expect(after["a:check"].value).not.toBe(hashes["a:check"].value);
        const fixed = await nx(workspace, ["run-many", "-t", "check", "-p", "a,b"], real);
        expectStatus(fixed, 0);
        expect(ran(workspace)).toEqual([
          "check --all-targets --keep-going --message-format=json -p a -p b",
        ]);
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT,
  );
});
