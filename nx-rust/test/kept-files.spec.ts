import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { type ExecutorContext, getOutputsForTargetAndConfiguration, type Task } from "@nx/devkit";
import type { CargoDirectories } from "../src/cargo/directories";
import type { CargoPackage } from "../src/cargo/metadata";
import * as bridge from "../src/compatibility/nx-bridge";
import type { GroupMember } from "../src/executors/group-run";
import type { GroupSelection } from "../src/executors/groups";
import {
  filesToKeep,
  type KeptCandidate,
  keepFiles,
  type Keeping,
  putBack,
} from "../src/executors/kept-files";
import { createStage, sharedBuildFolders, stageFolderName } from "../src/executors/stage";

// Restoring executables after a test batch: which
// files a test or bench group keeps, in a stage of the artifact directory,
// and how it puts them back. The runs through the real Nx batch runner are in
// batch-runs.spec.ts and test-after-build.spec.ts.

let root: string;
let artifact: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nx-rust-kept-"));
  artifact = join(root, "rust", "target");
  mkdirSync(artifact, { recursive: true });
});
afterEach(() => {
  for (const folder of [root, artifact, join(artifact, "debug")]) {
    if (existsSync(folder)) {
      chmodSync(folder, 0o755);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

const directories = (): CargoDirectories => ({ artifact, build: artifact });

describe("filesToKeep", () => {
  /** A crate with a binary of its name, and an integration test where `tested`. */
  const crate = (name: string, tested = true, more: CargoPackage["targets"] = []): CargoPackage =>
    ({
      id: `path+file:///${name}#0.1.0`,
      name,
      targets: [
        { name, kind: ["bin"], test: true },
        ...(tested ? [{ name: "it", kind: ["test"], test: true }] : []),
        ...more,
      ],
    }) as unknown as CargoPackage;
  const task = (project: string, target: string, outputs: string[] = [], cache = true): Task =>
    ({
      id: `${project}:${target}`,
      target: { project, target },
      outputs,
      cache,
      overrides: {},
    }) as unknown as Task;
  const contextOf = (tasks: Task[]): ExecutorContext =>
    ({
      root,
      taskGraph: {
        roots: [],
        dependencies: {},
        continuousDependencies: {},
        tasks: Object.fromEntries(tasks.map((entry) => [entry.id, entry])),
      },
      projectGraph: {
        dependencies: {},
        nodes: Object.fromEntries(
          [...new Set(tasks.map((entry) => entry.target.project))].map((name) => [
            name,
            {
              name,
              type: "lib",
              data: {
                root: "",
                targets: Object.fromEntries(
                  tasks
                    .filter((entry) => entry.target.project === name)
                    .map((entry) => [
                      entry.target.target,
                      entry.target.target === "pack"
                        ? {}
                        : {
                            metadata: {
                              cargo: {
                                target:
                                  entry.target.target === "compile" ? "build" : entry.target.target,
                              },
                            },
                          },
                    ]),
                ),
              },
            },
          ]),
        ),
      },
    }) as unknown as ExecutorContext;
  /** The group's members, one per crate, each with the workspace's members. */
  const membersOf = (
    target: "test" | "bench",
    crates: CargoPackage[],
    workspace: CargoPackage[],
    options: Record<string, unknown> = {},
    env: NodeJS.ProcessEnv = {},
  ): GroupMember[] =>
    crates.map(
      (pkg) =>
        ({
          prepared: {
            task: `${pkg.name}:${target}`,
            target,
            options,
            env,
            cwd: join(root, "rust"),
          },
          invocation: { cwd: join(root, "rust"), workspaceMembers: workspace, package: pkg },
          context: {},
        }) as unknown as GroupMember,
    );
  const workspace: GroupSelection = { kind: "workspace", host: "x86_64-unknown-linux-gnu" };
  const crates: GroupSelection = { kind: "crates" };
  const pa = crate("pa");
  const pb = crate("pb");
  const lonely = crate("lonely", false);
  const all = [pa, pb, lonely];
  const kept = (
    members: GroupMember[],
    selection: GroupSelection,
    tasks: Task[],
    match?: bridge.MatchGlobPaths,
  ): { path: string; owner: string }[] => {
    const result = filesToKeep(
      members,
      members.map((member) => member.prepared.task),
      selection,
      contextOf(tasks),
      match,
      directories,
    );
    if ("problem" in result) {
      throw new Error(result.problem);
    }
    return result.files.map(({ path, owner }) => ({ path: relative(root, path), owner }));
  };
  const builds = (...names: string[]): Task[] =>
    names.map((name) => task(name, "build", [`rust/target/debug/${name}`]));

  it("names the final files of every crate that the group's cargo test can link again, where a cached build stores them", () => {
    expect(
      kept(membersOf("test", [pa], all), workspace, [
        ...builds("pa", "pb", "lonely"),
        task("pa", "test"),
      ]),
    ).toEqual([
      { path: "rust/target/debug/pa", owner: "pa:build" },
      { path: "rust/target/debug/pb", owner: "pb:build" },
    ]);
  });

  it("names for bench every crate with a binary, in the folder of the bench profile", () => {
    expect(
      kept(membersOf("bench", [pa], all), workspace, [
        task("pa", "build", ["rust/target/release/pa"]),
        task("lonely", "build", ["rust/target/release/lonely"]),
        task("pb", "build", ["rust/target/debug/pb"]),
      ]),
    ).toEqual([
      { path: "rust/target/release/pa", owner: "pa:build" },
      { path: "rust/target/release/lonely", owner: "lonely:build" },
    ]);
  });

  it("names only its own crates and their projects' builds for a group that selects them", () => {
    expect(
      kept(membersOf("test", [pb], all), crates, [...builds("pa", "pb"), task("pb", "test")]),
    ).toEqual([{ path: "rust/target/debug/pb", owner: "pb:build" }]);
  });

  it("names the files in the folders of the group's triple and profile, every final file kind of a build", () => {
    const shaped = crate("shaped", true, [
      { name: "shaped", kind: ["cdylib", "staticlib"] },
    ] as CargoPackage["targets"]);
    const folder = "rust/target/x86_64-unknown-linux-gnu/custom";
    expect(
      kept(
        membersOf("test", [shaped], [shaped], {
          targetTriple: "x86_64-unknown-linux-gnu",
          profile: "custom",
        }),
        workspace,
        [
          task("shaped", "build", [
            `${folder}/shaped`,
            `${folder}/libshaped.so`,
            `${folder}/libshaped.dylib`,
            `${folder}/libshaped.a`,
          ]),
        ],
      ),
    ).toEqual(
      ["shaped", "libshaped.so", "libshaped.dylib", "libshaped.a"].map((name) => ({
        path: `${folder}/${name}`,
        owner: "shaped:build",
      })),
    );
  });

  // Cargo replaces host-tuple with the host's triple and builds into that
  // triple's folder, which a cached build that names the triple stores.
  it("names the files in the host triple's folder where the option or the configuration says host-tuple, and none for a target specification file", () => {
    const host = /^host: (\S+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
    expect(host).toBeDefined();
    const build = (folder: string) => [
      task("pa", "build", [`rust/target/${folder}/release/pa`]),
      task("pa", "bench"),
    ];
    // The option, in a group that selects its crate, asks rustc for the host.
    expect(
      kept(
        membersOf("bench", [pa], all, { targetTriple: "host-tuple" }, process.env),
        crates,
        build(host as string),
      ),
    ).toEqual([{ path: `rust/target/${host}/release/pa`, owner: "pa:build" }]);
    // A target specification file names a folder that the plugin cannot tell.
    expect(
      kept(
        membersOf("bench", [pa], all, { targetTriple: "spec.json" }, process.env),
        crates,
        build("spec"),
      ),
    ).toEqual([]);
    // The configuration, in a group of the whole workspace, which knows the host.
    mkdirSync(join(root, "rust", ".cargo"), { recursive: true });
    writeFileSync(join(root, "rust", ".cargo", "config.toml"), '[build]\ntarget = "host-tuple"\n');
    expect(
      kept(membersOf("test", [pa], all), workspace, [
        task("pa", "build", ["rust/target/x86_64-unknown-linux-gnu/debug/pa"]),
      ]),
    ).toEqual([{ path: "rust/target/x86_64-unknown-linux-gnu/debug/pa", owner: "pa:build" }]);
  });

  // @mara verifies ADR-STAGED-BUILDS
  // @mara verifies ADR-TEST-AFTER-BUILD
  it("checks the same resolved paths for collisions and for files a test puts back", () => {
    const file = "rust/target/debug/pa";
    const members = membersOf("test", [pa], all);
    const peer = task("pa", "compile", [file]);
    for (const [outputs, includes] of [
      [["rust/target/debug///"], true],
      [["."], true],
      [[root], true],
      [[join(root, file)], true],
      [["rust/*/debug/p?"], true],
      [["rust/{target,dist}"], true],
      [["!rust/target/debug/pb"], true],
      [["rust/target/debug", "!rust/target/debug/!(pa)"], true],
      [["rust/target/debug", "!rust/target/debug/!(pb)"], false],
      [["rust/target/!(debug)"], true],
      [["rust/target/!(debug)", "!rust/target/debu[gh]/*", "!rust/target/!(debug)/*"], true],
      [["rust/target", "!rust/target/!(debug)", "!rust/target/debug/secret"], false],
      [["rust/target/debug", `!${join(root, file)}`], false],
      [["rust/**", "!rust/target/deb*/"], false],
      [["!rust/target/debug/pa"], false],
      [["rust/target/release/*"], false],
    ] as const) {
      const build = task("pa", "build", [...outputs]);
      const refused = sharedBuildFolders([build.id, peer.id], contextOf([build, peer]));
      const files = kept(members, crates, [task("pa", "test"), build]);
      expect({ outputs, refused: [...refused.keys()], files }).toEqual({
        outputs,
        refused: includes ? [build.id, peer.id] : [],
        files: includes ? [{ path: file, owner: build.id }] : [],
      });
    }
  });

  // @mara verifies REQ-CACHE-OUTPUTS
  // @mara verifies ADR-STAGED-BUILDS
  it("protects ..config through a linked root unless Nx excludes the file", () => {
    const repo = join(realpathSync(root), "repo");
    const link = join(root, "linked");
    mkdirSync(join(repo, "..config"), { recursive: true });
    symlinkSync(repo, link);
    symlinkSync("..config", join(repo, "out"));
    artifact = join(link, "out", "target");
    const file = "..config/target/debug/pa";
    const peer = task("pa", "compile", [file], false);
    const members = membersOf("test", [pa], [pa]);
    // Nx validates the tokens before substituting the path.
    const resolve = (path: string, ...outputs: string[]) =>
      getOutputsForTargetAndConfiguration(
        { project: "pa", target: "build" },
        { path },
        {
          name: "pa",
          type: "lib",
          data: { root: "rust", targets: { build: { outputs } } },
        },
      );
    const folder = "{workspaceRoot}/..config/target";
    const reentered = resolve(file, folder, "!{workspaceRoot}/../repo/{options.path}");
    expect(reentered).toEqual(["..config/target", `!repo/${file}`]);
    for (const [outputs, includes, repository = link] of [
      [[`${link}//..config/./target///`], true],
      [[join(repo, file)], true],
      [["..config//target/*/p?"], true],
      [["./rust/../"], true],
      [[`${repo}/./`], true],
      [[".", `!${join(link, file)}`], false],
      [resolve(join(link, file), folder, "!{options.path}"), false],
      [resolve(join(repo, file), folder, "!{options.path}"), true],
      [resolve(join(repo, file), "!{options.path}"), true],
      [resolve(join(repo, file), folder, "!{options.path}"), false, repo],
      [resolve("../repo/..config/target", "{options.path}"), false, repo],
      [resolve(`../repo/${file}`, folder, "!{options.path}"), true, repo],
      [reentered, false, repo],
      [reentered, true, link],
      [[...reentered, "!..config/target/debug/!(pa)"], true, repo],
      [[...reentered, "!repo/..config/target/debug/!(pa)"], true, repo],
      [[...reentered, "!debug/!(pa)"], true, repo],
      [["..config/target", `!linked/${file}`, "!linked/..config/target/debug/!(pa)"], true, link],
      [[join(link, "out/target")], false],
      [["../..config/target", "!other"], false],
      [["!../..config/target"], true],
      [[`!${join(repo, "..", "other")}`], true],
    ] as const) {
      const build = task("pa", "build", [...outputs]);
      const context = { ...contextOf([build, peer]), root: repository };
      const refused = sharedBuildFolders([build.id, peer.id], context);
      const result = filesToKeep(members, ["pa:test"], workspace, context, undefined, directories);
      expect({ outputs, refused: [...refused.keys()] }).toEqual({
        outputs,
        refused: includes ? [build.id, peer.id] : [],
      });
      expect(result).toMatchObject({
        files: includes ? [{ path: join(repo, file), owner: build.id }] : [],
      });
    }
  });

  // @mara verifies REQ-CACHE-OUTPUTS
  it("keeps no files when the artifact directory links outside the repository", () => {
    const repo = join(root, "rust");
    symlinkSync("..", join(repo, "out"));
    artifact = join(repo, "out", "..config", "target");
    const build = task("pa", "build", ["."]);
    const context = { ...contextOf([build]), root: repo };
    const members = membersOf("test", [pa], [pa]);
    expect(
      filesToKeep(members, ["pa:test"], workspace, context, undefined, directories),
    ).toMatchObject({ files: [] });
  });

  // @mara verifies REQ-CACHE-OUTPUTS
  it.each(["..", "dir/../../outside", "../..config/target"])(
    "ignores an output outside the repository even when a peer declares the root: %s",
    (outside) => {
      const build = task("pa", "build", [outside]);
      const peer = task("pa", "compile", ["."]);
      expect(sharedBuildFolders([build.id, peer.id], contextOf([build, peer])).size).toBe(0);
    },
  );

  // @mara verifies ADR-STAGED-BUILDS
  it("refuses an uncached writer but keeps files only for the cached owner", () => {
    const file = "rust/target/debug/pa";
    const writer = task("pa", "compile", ["rust/target/*/pa"], false);
    const build = task("pa", "build", [file]);
    const tasks = [writer, build];
    const refused = sharedBuildFolders([writer.id, build.id], contextOf(tasks));
    expect([...refused.keys()]).toEqual([writer.id, build.id]);
    expect(kept(membersOf("test", [pa], all), crates, [task("pa", "test"), ...tasks])).toEqual([
      { path: file, owner: build.id },
    ]);
  });

  it("takes an output that is the repository root as a folder above every file", () => {
    const members = membersOf("test", [pa], all);
    for (const outputs of [["."], [root], [".", "!rust/target/debug/pb"]]) {
      expect(kept(members, workspace, [task("pa", "build", outputs)])).toEqual([
        { path: "rust/target/debug/pa", owner: "pa:build" },
        ...(outputs.length === 1 ? [{ path: "rust/target/debug/pb", owner: "pa:build" }] : []),
      ]);
    }
  });

  it("takes a folder, a glob and an exclusion as Nx stores them, and an absolute output inside the repository", () => {
    const members = membersOf("test", [pa], all);
    expect(kept(members, workspace, [task("pa", "build", ["rust/target"])])).toEqual([
      { path: "rust/target/debug/pa", owner: "pa:build" },
      { path: "rust/target/debug/pb", owner: "pa:build" },
    ]);
    expect(kept(members, workspace, [task("pa", "build", ["rust/target/*/p?"])])).toEqual([
      { path: "rust/target/debug/pa", owner: "pa:build" },
      { path: "rust/target/debug/pb", owner: "pa:build" },
    ]);
    // A folder that a glob matches stands for its files.
    expect(kept(members, workspace, [task("pa", "build", ["rust/*"])])).toHaveLength(2);
    expect(
      kept(members, workspace, [
        task("pa", "build", ["rust/target/debug", "!rust/target/debug/pb"]),
      ]),
    ).toEqual([{ path: "rust/target/debug/pa", owner: "pa:build" }]);
    expect(
      kept(members, workspace, [
        task("pa", "build", [
          join(root, "rust/target/debug"),
          `!${join(root, "rust/target/debug/pb")}`,
        ]),
      ]),
    ).toEqual([{ path: "rust/target/debug/pa", owner: "pa:build" }]);
    // An output spelled through a symbolic link names no file at the
    // physical path below the artifact directory.
    symlinkSync(join(root, "rust"), join(root, "linked"));
    expect(kept(members, workspace, [task("pa", "build", ["linked/target/debug/pa"])])).toEqual([]);
    // Nx cannot store an output outside the repository.
    expect(kept(members, workspace, [task("pa", "build", [join(tmpdir(), "elsewhere")])])).toEqual(
      [],
    );
  });

  it("names nothing that an uncached build, a build with empty outputs, or another target stores", () => {
    const members = membersOf("test", [pa], all);
    expect(
      kept(members, workspace, [task("pa", "build", ["rust/target/debug/pa"], false)]),
    ).toEqual([]);
    expect(kept(members, workspace, [task("pa", "build", [])])).toEqual([]);
    expect(kept(members, workspace, [task("pack", "pack", ["rust/target/debug/pa"])])).toEqual([]);
    // A build under another name, which the metadata tells, counts.
    expect(kept(members, workspace, [task("pa", "compile", ["rust/target/debug/pa"])])).toEqual([
      { path: "rust/target/debug/pa", owner: "pa:compile" },
    ]);
  });

  it("names nothing for a group of another target, and asks cargo nothing where no cached build stores a file", () => {
    const report = jest.fn(directories);
    const members = membersOf("test", [pa], all);
    const lint = members.map((member) => ({
      ...member,
      prepared: { ...member.prepared, target: "lint" },
    })) as unknown as GroupMember[];
    for (const [group, tasks] of [
      [lint, builds("pa")],
      [members, [task("pa", "test")]],
    ] as const) {
      expect(
        filesToKeep(group, ["pa:test"], workspace, contextOf([...tasks]), undefined, report),
      ).toEqual({
        files: [],
      });
    }
    expect(report).not.toHaveBeenCalled();
  });

  it("fails the group where a glob needs Nx's glob matching and it cannot be loaded, and where cargo reports no directories", () => {
    const members = membersOf("test", [pa], all);
    const load = jest.spyOn(bridge, "loadNxNative").mockImplementation(() => {
      throw new Error("no native module");
    });
    try {
      expect(
        filesToKeep(
          members,
          ["pa:test"],
          workspace,
          contextOf([task("pa", "build", ["rust/target/*/pa"])]),
          undefined,
          directories,
        ),
      ).toEqual({
        problem:
          "could not match the outputs rust/target/*/pa of pa:build with Nx: no native module",
      });
      const graph = contextOf([
        task("pa", "build", ["rust/target/*/pa"]),
        task("pa", "compile", ["rust/target/debug/pa"]),
      ]);
      expect(sharedBuildFolders(["pa:compile"], graph).get("pa:compile")).toContain(
        "could not match the outputs rust/target/*/pa of pa:build with Nx: no native module",
      );
      // Outputs that name paths need no matching.
      expect(kept(members, workspace, builds("pa"))).toHaveLength(1);
    } finally {
      load.mockRestore();
    }
    const { DirectoryReportError } = jest.requireActual("../src/cargo/directories");
    expect(
      filesToKeep(members, ["pa:test"], workspace, contextOf(builds("pa")), undefined, () => {
        throw new DirectoryReportError("cargo metadata failed", "");
      }),
    ).toEqual({
      problem: expect.stringMatching(
        /^could not get Cargo's directories for the group, .*: cargo metadata failed$/,
      ),
    });
  });
});

describe("keepFiles and putBack", () => {
  const file = (name: string, text = "plain"): KeptCandidate => {
    const path = join(artifact, "debug", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return { path, owner: `${name}:build` };
  };
  const keep = (files: KeptCandidate[]): Keeping => {
    const result = keepFiles(files, directories());
    if ("problem" in result) {
      throw new Error(result.problem);
    }
    return result.keeping;
  };
  const stages = (): string[] =>
    existsSync(join(artifact, stageFolderName)) ? readdirSync(join(artifact, stageFolderName)) : [];

  it("keeps a file in a stage, at its path relative to the artifact directory, and puts it back where a command replaced it", () => {
    const pa = file("pa");
    const before = statSync(pa.path).ino;
    const keeping = keep([pa]);
    expect(relative(artifact, keeping.files[0].staged)).toMatch(
      new RegExp(`^\\${stageFolderName}/\\d+-\\d+/debug/pa$`),
    );
    unlinkSync(pa.path);
    writeFileSync(pa.path, "extra");
    expect(putBack(keeping)).toEqual({ problems: [] });
    expect(readFileSync(pa.path, "utf8")).toBe("plain");
    expect(statSync(pa.path).ino).toBe(before);
    // No name is left beside the file, and the stage is gone.
    expect(readdirSync(join(artifact, "debug"))).toEqual(["pa"]);
    expect(stages()).toEqual([]);
  });

  it("puts back a file that a command removed, and leaves one that no command touched as it is", () => {
    const pa = file("pa");
    const pb = file("pb");
    const untouched = statSync(pb.path);
    const keeping = keep([pa, pb]);
    unlinkSync(pa.path);
    expect(putBack(keeping)).toEqual({ problems: [] });
    expect(readFileSync(pa.path, "utf8")).toBe("plain");
    const after = statSync(pb.path);
    expect([after.ino, after.mtimeMs, after.nlink]).toEqual([
      untouched.ino,
      untouched.mtimeMs,
      untouched.nlink,
    ]);
  });

  it("keeps no missing file, no folder and no symbolic link, and makes no stage for nothing", () => {
    mkdirSync(join(artifact, "debug", "folder"), { recursive: true });
    const pa = file("pa");
    symlinkSync(pa.path, join(artifact, "debug", "link"));
    expect(
      keep(
        ["missing", "folder", "link"].map((name) => ({
          path: join(artifact, "debug", name),
          owner: `${name}:build`,
        })),
      ),
    ).toEqual({ files: [] });
    expect(stages()).toEqual([]);
  });

  it("reports a file that a command wrote in place, or whose permissions it changed", () => {
    const pa = file("pa");
    const pb = file("pb");
    const keeping = keep([pa, pb]);
    writeFileSync(pa.path, "extra, longer");
    chmodSync(pb.path, 0o600);
    const { problems } = putBack(keeping);
    expect(problems).toEqual([
      expect.stringMatching(
        /debug\/pa, which pa:build stores, was written in place or had its permissions changed while/,
      ),
      expect.stringMatching(
        /debug\/pb, which pb:build stores, was written in place or had its permissions changed while/,
      ),
    ]);
    expect(stages()).toEqual([]);
  });

  it("reports a file that it cannot put back", () => {
    const pa = file("pa");
    const keeping = keep([pa]);
    unlinkSync(pa.path);
    unlinkSync(keeping.files[0].staged);
    const { problems } = putBack(keeping);
    expect(problems).toEqual([
      expect.stringMatching(/^could not put back .*debug\/pa, which pa:build stores, from /),
    ]);
    expect(stages()).toEqual([]);
  });

  // Root can write into a folder without write permission.
  (process.getuid?.() === 0 ? describe.skip : describe)(
    "in folders that cannot be read or written",
    () => {
      it("reports a file that it cannot keep, and leaves no stage", () => {
        const pa = file("pa");
        chmodSync(artifact, 0o555);
        expect(keepFiles([pa], directories())).toEqual({
          problem: expect.stringMatching(
            /^could not make a stage to keep the files of the command's builds in: /,
          ),
        });
      });

      it("reports a file that it cannot look at, instead of taking it as missing", () => {
        const pa = file("pa");
        chmodSync(join(artifact, "debug"), 0o000);
        expect(keepFiles([pa], directories())).toEqual({
          problem: expect.stringMatching(/^could not look at .*debug\/pa, which pa:build stores: /),
        });
      });
    },
  );

  // nxr-nbdazw: a batch process killed while its group runs leaves only its
  // stage, with the kept files in it, and no name beside the files; the next
  // group that keeps files removes it, since its process has ended.
  it("leaves only a stage where the process ends before it puts back, which the next keeping removes", () => {
    const pa = file("pa");
    const dead = createStage(directories(), { pid: 999_999_999, start: "ticks:1" }, () => "dead");
    writeFileSync(join(dead.path, "pa"), "kept by a killed batch");
    expect(readdirSync(join(artifact, "debug"))).toEqual(["pa"]);
    expect(stages()).toEqual([relative(join(artifact, stageFolderName), dead.path)]);
    const keeping = keep([pa]);
    expect(existsSync(dead.path)).toBe(false);
    expect(putBack(keeping)).toEqual({ problems: [] });
    expect(stages()).toEqual([]);
  });
});
