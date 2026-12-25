import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorContext, Task } from "@nx/devkit";
import {
  createStage,
  moveStagedFiles,
  removeStage,
  sharedBuildFolders,
  type Stage,
  stagedFinalFiles,
  stageFlags,
  stagesCommand,
  withStage,
} from "../src/executors/stage";
import { parseJsonStep } from "../src/executors/cargo-output";
import type { GroupInvocation } from "../src/executors/task";

// Staged builds: the stage that a
// whole-workspace build and the compile of napi-build and wasm-build build
// in, and what moves out of it. The runs through the real Nx batch runner
// are in batch-deferral.spec.ts.

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nx-rust-stage-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const directories = () => ({ artifact: join(root, "target"), build: join(root, "build dir") });
const stages = () => join(root, "target", ".nx-rust-stage");

describe("stageFlags", () => {
  it("gives cargo the stage and the build directory that it would use anyway", () => {
    const stage: Stage = { path: "/repo/target/.nx-rust-stage/7-0", directories: directories() };
    expect(stageFlags(stage)).toEqual([
      "--target-dir",
      "/repo/target/.nx-rust-stage/7-0",
      "--config",
      `build.build-dir="${root}/build dir"`,
    ]);
  });
});

describe("stagesCommand", () => {
  it.each<[string, "workspace" | "crates" | "alone", boolean]>([
    ["build", "workspace", true],
    ["build", "crates", false],
  ])("stages %s selecting %s: %s", (target, kind, staged) => {
    expect(stagesCommand(target, { kind })).toBe(staged);
  });
});

describe("withStage", () => {
  it("adds the flags to the command and every step, before the arguments after --", () => {
    const stage: Stage = { path: "/s", directories: { artifact: "/t", build: "/b" } };
    const invocation = {
      cwd: "/w",
      args: ["build", "--workspace"],
      steps: [
        { kind: "json", args: ["build", "--workspace"] },
        { kind: "command", args: ["run", "--", "x"] },
      ],
    } as unknown as GroupInvocation;
    const staged = withStage(invocation, stage);
    const flags = ["--target-dir", "/s", "--config", 'build.build-dir="/b"'];
    expect(staged.args).toEqual(["build", "--workspace", ...flags]);
    expect(staged.steps.map((step) => step.args)).toEqual([
      ["build", "--workspace", ...flags],
      ["run", ...flags, "--", "x"],
    ]);
    expect(invocation.args).toEqual(["build", "--workspace"]);
    // What names the command's configuration, without the stage.
    expect(staged.unstagedArgs).toEqual(["build", "--workspace"]);
    expect(withStage(staged, stage).unstagedArgs).toEqual(["build", "--workspace"]);
  });
});

describe("createStage and removeStage", () => {
  const owner = { pid: 4242, start: "ticks:1" };

  it("makes a marked stage in the artifact directory and removes it with everything in it", () => {
    const stage = createStage(directories(), owner, () => "dead");
    expect(stage.path).toMatch(/\/target\/\.nx-rust-stage\/4242-\d+$/);
    expect(JSON.parse(readFileSync(join(stage.path, ".nx-rust-owner"), "utf8"))).toEqual(owner);
    mkdirSync(join(stage.path, "debug"));
    writeFileSync(join(stage.path, "debug", "pa"), "x");
    const second = createStage(directories(), owner, () => "dead");
    expect(second.path).not.toBe(stage.path);
    expect(removeStage(stage)).toBeUndefined();
    expect(existsSync(stage.path)).toBe(false);
    expect(existsSync(second.path)).toBe(true);
  });

  it("removes nothing that is no stage of the artifact directory", () => {
    const folder = join(root, "target", "debug");
    mkdirSync(folder, { recursive: true });
    expect(removeStage({ path: folder, directories: directories() })).toMatch(/is no stage of/);
    expect(removeStage({ path: join(stages(), "other"), directories: directories() })).toMatch(
      /is no stage of/,
    );
    expect(existsSync(folder)).toBe(true);
  });
});

describe("stagedFinalFiles and moveStagedFiles", () => {
  let stage: Stage;
  beforeEach(() => {
    stage = createStage(directories(), { pid: 1, start: "x" }, () => "dead");
  });
  const file = (relativePath: string, text: string): string => {
    const path = join(stage.path, relativePath);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const artifact = (packageId: string, kind: string[], filenames: string[]): string =>
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: packageId,
      target: { kind, name: "x" },
      filenames,
    });

  // @mara verifies ADR-STAGED-BUILDS
  it("names the final artifacts of the group's own packages in the stage, and the records of all their targets", () => {
    const pa = file("debug/pa", "pa");
    file("debug/pa.d", "pa.d");
    const dwp = file("debug/pa.dwp", "dwp");
    const so = file("debug/libpc.so", "so");
    const a = file("debug/libpc.a", "a");
    file("debug/libpc.d", "libpc.d");
    const rlib = file("debug/libpc.rlib", "rlib");
    const pb = file("debug/pb", "pb");
    file("debug/libpd.d", "libpd.d");
    const pm = file("debug/libpm.so", "pm");
    file("debug/libpm.d", "libpm.d");
    const wasm = file("wasm32-unknown-unknown/debug/codec.wasm", "wasm");
    const output = [
      "   Compiling pa v0.1.0",
      "    Building [==>    ] 1/3: pa\r" + artifact("pa-id", ["bin"], [pa, dwp]),
      artifact("pc-id", ["cdylib", "staticlib", "rlib"], [so, a, rlib]),
      artifact(
        "pd-id",
        ["lib"],
        [file("debug/libpd.rlib", "pd"), join(root, "build dir", "libpd.rmeta")],
      ),
      artifact("pm-id", ["proc-macro"], [pm]),
      artifact("pb-id", ["bin"], [pb]),
      artifact("codec-id", ["cdylib"], [wasm]),
      artifact("pa-id", ["custom-build"], [join(root, "build dir", "build-script-build")]),
      "{not json",
    ].join("\n");
    const files = stagedFinalFiles(
      parseJsonStep(output).artifacts,
      stage,
      new Set(["pa-id", "pc-id", "pd-id", "pm-id", "codec-id"]),
    );
    const target = join(root, "target");
    expect(
      files.map(({ from, to, packageId }) => [from.slice(stage.path.length + 1), to, packageId]),
    ).toEqual([
      ["debug/pa", join(target, "debug/pa"), "pa-id"],
      ["debug/pa.d", join(target, "debug/pa.d"), "pa-id"],
      ["debug/pa.dwp", join(target, "debug/pa.dwp"), "pa-id"],
      ["debug/libpc.so", join(target, "debug/libpc.so"), "pc-id"],
      ["debug/libpc.d", join(target, "debug/libpc.d"), "pc-id"],
      ["debug/libpc.a", join(target, "debug/libpc.a"), "pc-id"],
      // An rlib-only library and a proc macro: their records, not their files.
      ["debug/libpd.d", join(target, "debug/libpd.d"), "pd-id"],
      ["debug/libpm.d", join(target, "debug/libpm.d"), "pm-id"],
      [
        "wasm32-unknown-unknown/debug/codec.wasm",
        join(target, "wasm32-unknown-unknown/debug/codec.wasm"),
        "codec-id",
      ],
    ]);
  });

  // @mara verifies ADR-STAGED-BUILDS
  it("moves each file by rename, replacing the one in the artifact directory in one step", () => {
    const pa = file("debug/pa", "new");
    const inode = statSync(pa).ino;
    const target = join(root, "target", "debug", "pa");
    mkdirSync(join(root, "target", "debug"), { recursive: true });
    writeFileSync(target, "old");
    const problems = moveStagedFiles(stage, [{ from: pa, to: target, packageId: "pa-id" }]);
    expect(problems).toEqual(new Map());
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(statSync(target).ino).toBe(inode);
    expect(existsSync(pa)).toBe(false);
  });

  it("creates the folder of a profile or triple that the artifact directory does not have yet", () => {
    const pa = file("x86_64-unknown-linux-gnu/release/pa", "pa");
    const target = join(root, "target", "x86_64-unknown-linux-gnu", "release", "pa");
    expect(moveStagedFiles(stage, [{ from: pa, to: target, packageId: "pa-id" }])).toEqual(
      new Map(),
    );
    expect(readFileSync(target, "utf8")).toBe("pa");
  });
});

describe("sharedBuildFolders", () => {
  const graphTask = (id: string, outputs: string[], overrides = {}): Task => {
    const [project, target] = id.split(":");
    return { id, target: { project, target }, overrides, outputs, cache: true };
  };
  const cargo = (target: string) => ({
    metadata: {
      cargo: {
        target,
        artifactDirectory: "rust/target",
        artifactFiles: [{ file: "pa", kind: "binary", declared: true }],
      },
    },
  });
  const context = (tasks: Task[]): ExecutorContext =>
    ({
      root: "/repo",
      taskGraph: {
        roots: [],
        dependencies: {},
        continuousDependencies: {},
        tasks: Object.fromEntries(tasks.map((task) => [task.id, task])),
      },
      projectGraph: {
        dependencies: {},
        nodes: {
          pa: {
            name: "pa",
            type: "lib",
            data: {
              root: "",
              targets: {
                build: cargo("build"),
                "build-alt": cargo("build"),
                "build-wasm": cargo("build"),
                pack: {},
                "napi-build": cargo("napi-build"),
              },
            },
          },
          pb: { name: "pb", type: "lib", data: { root: "", targets: { build: cargo("build") } } },
        },
      },
    }) as unknown as ExecutorContext;
  const host = "x86_64-unknown-linux-gnu";

  // @mara verifies REQ-DIAGNOSTICS
  it("names the shared directory itself even before the first build creates it", () => {
    const folder = "rust/target/debug";
    const refused = sharedBuildFolders(
      ["pa:build"],
      context([graphTask("pa:build", [folder]), graphTask("pa:build-alt", [folder])]),
    );
    expect(refused.get("pa:build")).toContain(`artifact directory, ${folder},`);
  });

  // @mara verifies REQ-BATCHING
  it("matches two globs against the crate's final files before cargo runs", () => {
    const ids = ["pa:build", "pa:build-alt"];
    const first = graphTask(ids[0], ["rust/*/debug/p?"]);
    const second = graphTask(ids[1], ["rust/target/*/p*"]);
    expect([...sharedBuildFolders(ids, context([first, second])).keys()]).toEqual(ids);
    expect(
      sharedBuildFolders(ids, context([first, graphTask(ids[1], ["rust/target/release/*"])])),
    ).toEqual(new Map());
  });

  // @mara verifies ADR-STAGED-BUILDS
  it.each([
    [["rust/target/*/*.d"], ["rust/target/debug"]],
    [["dist/*.d"], ["dist/pa.*"]],
  ])("refuses shared outputs beyond the declared binary in %j and %j", (left, right) => {
    const ids = ["pa:build", "pa:build-alt"];
    const tasks = [graphTask(ids[0], left), graphTask(ids[1], right)];
    expect([...sharedBuildFolders(ids, context(tasks)).keys()]).toEqual(ids);
  });

  it.each([
    [["dist/*.d"], ["dist/*.node"]],
    [["dist/**", "!dist/deb*"], ["dist/debug/pa.d"]],
  ])("allows disjoint outputs in %j and %j", (left, right) => {
    const ids = ["pa:build", "pa:build-alt"];
    const tasks = [graphTask(ids[0], left), graphTask(ids[1], right)];
    expect(sharedBuildFolders(ids, context(tasks))).toEqual(new Map());
  });

  // @mara verifies REQ-DIAGNOSTICS
  it("names the folder above the first wildcard in a shared glob", () => {
    const ids = ["pa:build", "pa:build-alt"];
    const tasks = ids.map((id) => graphTask(id, ["dist/**/*.node"]));
    const refused = sharedBuildFolders(ids, context(tasks));
    for (const id of ids) {
      expect(refused.get(id)).toContain("artifact directory, dist,");
    }
  });

  // @mara verifies REQ-DIAGNOSTICS
  it("refuses two builds of one crate whose outputs, as Nx resolved them, share a file", () => {
    // An implicit and an explicit host triple: Nx resolved both outputs into
    // the triple's folder.
    const refused = sharedBuildFolders(
      ["pa:build", "pa:build-alt", "pb:build"],
      context([
        graphTask("pa:build", [`rust/target/${host}/debug/pa`]),
        graphTask("pa:build-alt", [`rust/target/./${host}/debug/pa`], { targetTriple: host }),
        graphTask("pb:build", [`rust/target/${host}/debug/pb`]),
      ]),
    );
    expect([...refused.keys()]).toEqual(["pa:build", "pa:build-alt"]);
    expect(refused.get("pa:build")).toBe(
      `pa:build: pa:build-alt of this command builds the same crate into the same folder of its artifact directory, rust/target/${host}/debug, so that one build could overwrite the other's files. The task does not run, so that Nx stores no result for it. Run these tasks in separate nx commands.`,
    );
  });
});
