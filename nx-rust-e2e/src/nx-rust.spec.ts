import { NX_VERSION, workspaceRoot } from "@nx/devkit";
import { execFileSync, execSync, spawnSync } from "child_process";
import { createHash } from "crypto";
import { join, relative, sep } from "path";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import {
  CargoCall,
  CargoWrapper,
  changedFiles,
  fakeNxPackage,
  HARNESS_TIMEOUT,
  installFixture,
  repositoryFiles,
  testEnvironment,
  ToolFolders,
  withoutColours,
  taskOutput,
  withoutRunner,
  workspaceArgs,
  workspaceTestSteps,
} from "../../nx-rust/test/harness";
import { pluginVersionVariable } from "../../tools/scripts/local-registry";

const cargoExecutor = "@convesoft/nx-rust:cargo";
const cargoOutputsExecutor = "@convesoft/nx-rust:cargo-outputs";
const runExecutor = "@convesoft/nx-rust:run";
const lockfileExecutor = "@convesoft/nx-rust:lockfile";
const releasePublishExecutor = "@convesoft/nx-rust:release-publish";

/** The empty target defaults that init adds for the plugin's executors. */
const executorEntries = {
  [cargoExecutor]: {},
  [cargoOutputsExecutor]: {},
  [runExecutor]: {},
  [lockfileExecutor]: {},
  [releasePublishExecutor]: {},
};

/**
 * The package to install, by the version under which the global setup
 * published this run's build of the plugin, which no earlier run used.
 */
function pluginPackage(): string {
  const version = process.env[pluginVersionVariable];
  if (!version) {
    throw new Error(`${pluginVersionVariable} is not set: the global setup has not run.`);
  }
  return `@convesoft/nx-rust@${version}`;
}

/** The line with which init says which target defaults it added. */
function addedLine(executors: string[]): string {
  const names = executors.map((executor) => `"${executor}": {}`);
  const entries =
    names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Added ${entries} to targetDefaults in nx.json, keyed by the executors of the targets that nx-rust infers.`;
}

/** The lockfile task's cargo call in the workspace in `rust/`. */
const updateRustLockfile: CargoCall = { cwd: "rust", args: ["update", "--workspace"] };

/** The dependency of the crates' cached targets on the lockfile task of `rust`. */
const lockfileTask = { projects: ["directory:rust"], target: "lockfile" };

/** The part of that line that names no entry. */
const addedAny = "to targetDefaults in nx.json, keyed by the executors";

/** The cargo call with which graph creation reads the workspace in `rust/` of `subfolder-workspace`. */
const readRustWorkspace: CargoCall = {
  cwd: "rust",
  args: [
    "metadata",
    "--format-version",
    "1",
    "--no-deps",
    "--manifest-path",
    "{workspaceRoot}/rust/Cargo.toml",
  ],
};

/**
 * The same call with which a cached `build` or `doc` asks cargo for its
 * artifact directory: once in its artifact folder input, when Nx hashes the
 * task; when the task starts, once as the executor runs that input again to
 * say whether it fails, and once
 * more for its own check.
 */
const reportRustDirectories: CargoCall = readRustWorkspace;

/**
 * The call with which a task that selects its crate asks cargo, where its
 * command will start, for the package ID specifications of the members of
 * the workspace in `rust/`.
 */
const listRustMembers: CargoCall = {
  cwd: "rust",
  args: ["metadata", "--format-version", "1", "--no-deps"],
};

describe("@convesoft/nx-rust", () => {
  let projectDirectory: string;
  // Outside the test project, so that Nx does not see the wrapper.
  const wrapperDirectory = join(process.cwd(), "tmp", "cargo-wrapper");
  let cargo: CargoWrapper;
  /** What `nx add` printed, the files it changed and the cargo calls it made. */
  let added: { output: string; changed: string[]; calls: CargoCall[] };

  // This hook shells out synchronously twice, so its budget has to cover both
  // installs on a cold package manager cache. Otherwise work that succeeded
  // still fails on return.
  beforeAll(() => {
    projectDirectory = createTestProject();
    rmSync(wrapperDirectory, { recursive: true, force: true });
    cargo = CargoWrapper.install(wrapperDirectory);

    // A repository with a Cargo workspace that does not know the plugin yet.
    installFixture(projectDirectory, "subfolder-workspace", { "nx.json": "{}\n" });
    const before = repositoryFiles(projectDirectory);

    // The plugin has been built and published to a local registry in the
    // globalSetup. `nx add` installs it from there and runs its init generator.
    const result = spawnSync("pnpm", ["exec", "nx", "add", pluginPackage()], {
      cwd: projectDirectory,
      env: cargo.environment(testEnvironment()),
      encoding: "utf8",
    });
    const output = withoutColours(`${result.stdout}${result.stderr}`);
    if (result.status !== 0) {
      throw new Error(`nx add exited with status ${result.status}:\n${output}`);
    }
    added = {
      output,
      changed: changedFiles(before, repositoryFiles(projectDirectory)),
      calls: cargo.calls(projectDirectory),
    };
  }, 300_000);

  afterAll(() => {
    rmSync(wrapperDirectory, { recursive: true, force: true });
    if (projectDirectory) {
      // Cleanup the test project
      rmSync(projectDirectory, {
        recursive: true,
        force: true,
      });
    }
  });

  // @mara verifies REQ-INIT
  it("is registered by nx add, which changes no other file than the install's", () => {
    // The install changes the package manager's files: package.json, the
    // lockfile and pnpm-workspace.yaml, where pnpm records build scripts.
    // init writes nx.json and nothing else.
    const installFiles = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
    expect(added.changed.filter((path) => !installFiles.includes(path))).toEqual(["nx.json"]);
    expect(added.changed).toContain("package.json");
    expect(JSON.parse(readFileSync(join(projectDirectory, "nx.json"), "utf8"))).toEqual({
      plugins: ["@convesoft/nx-rust"],
      targetDefaults: executorEntries,
    });
    expect(added.output).toContain(addedLine(Object.keys(executorEntries)));
    expect(
      JSON.parse(readFileSync(join(projectDirectory, "package.json"), "utf8")).devDependencies,
    ).toHaveProperty("@convesoft/nx-rust");
    // init checked the workspace as graph creation does, before registering.
    expect(added.calls).toEqual([readRustWorkspace]);
    // Its report: the tools that are missing and not needed, and the build
    // directory inside the repository.
    expect(added.output).toMatch(/Not installed and not needed by your settings: .*cargo-audit/);
    expect(added.output).toContain("  rust: rust/target\n");
    expect(added.output).toContain('build-dir = "{cargo-cache-home}/build/{workspace-path-hash}"');
  });

  // A package that an earlier run published, still known to pnpm's cache,
  // would install without an error, were it the version that the tests ask for.
  it("installs the plugin that the global setup built", () => {
    const installed = join(projectDirectory, "node_modules", "@convesoft", "nx-rust");
    const built = join(workspaceRoot, "dist", "nx-rust");

    expect(fileDigests(installed)).toEqual(fileDigests(built));
  });

  // The suite runs on the Nx that this repository installs, so the range
  // names exactly the majors it has passed on (REQ-COMPATIBILITY).
  // @mara verifies REQ-COMPATIBILITY
  it("names the Nx major that the suite runs on, and no other, in its peer dependency range", () => {
    const installed = JSON.parse(
      readFileSync(
        join(projectDirectory, "node_modules", "@convesoft", "nx-rust", "package.json"),
        "utf8",
      ),
    );

    expect(installed.peerDependencies).toEqual({ nx: `^${NX_VERSION.split(".")[0]}` });
  });

  // The global setup builds the plugin from this project's folder, not from
  // the workspace root, and the package has to look the same either way.
  it("has the README and the licences at the package root", () => {
    const installed = join(projectDirectory, "node_modules", "@convesoft", "nx-rust");
    const sources = {
      "README.md": join(workspaceRoot, "nx-rust", "README.md"),
      "LICENSE-APACHE": join(workspaceRoot, "LICENSE-APACHE"),
      "LICENSE-MIT": join(workspaceRoot, "LICENSE-MIT"),
    };

    for (const [file, source] of Object.entries(sources)) {
      expect(readFileSync(join(installed, file), "utf8")).toEqual(readFileSync(source, "utf8"));
    }
  });

  // Agents and developers read the documentation of the installed version
  // there, through node_modules: PLUGIN.md and every file of nx-rust/docs, as
  // it is in the repository (ADR-BUNDLED-DOCS).
  // @mara verifies ADR-BUNDLED-DOCS
  it("has PLUGIN.md at the package root and the docs folder as it is", () => {
    const installed = join(projectDirectory, "node_modules", "@convesoft", "nx-rust");
    const docs = join(workspaceRoot, "nx-rust", "docs");

    expect(readFileSync(join(installed, "PLUGIN.md"), "utf8")).toEqual(
      readFileSync(join(workspaceRoot, "nx-rust", "PLUGIN.md"), "utf8"),
    );
    expect(fileDigests(join(installed, "docs"))).toEqual(fileDigests(docs));
    expect(Object.keys(fileDigests(docs))).toContain("index.mara.md");
  });

  // @mara verifies REQ-CRATE-GENERATORS
  it(
    "creates a crate with the installed library generator",
    () => {
      cargo.clear();
      const output = nx(projectDirectory, cargo, [
        "g",
        "@convesoft/nx-rust:library",
        "rust/crates/fresh",
      ]);

      expect(output).toContain("Generating @convesoft/nx-rust:library");
      expect(cargo.calls(projectDirectory)).toEqual([
        // Nx creates the graph before it runs the generator.
        readRustWorkspace,
        { cwd: ".", args: ["new", "--vcs", "none", "--lib", "rust/crates/fresh"] },
      ]);
      expect(
        readFileSync(join(projectDirectory, "rust/crates/fresh/Cargo.toml"), "utf8"),
      ).toContain('name = "fresh"');
    },
    HARNESS_TIMEOUT,
  );

  describe("with a fixture", () => {
    beforeAll(() => {
      installFixture(projectDirectory, "subfolder-workspace");
      // Ahead of Node's folder on the PATH that nx:run-commands builds.
      cargo.placeIn(join(projectDirectory, "node_modules", ".bin"));
    });

    beforeEach(() => cargo.clear());

    // @mara verifies REQ-INFERRED-PROJECTS
    // @mara verifies REQ-DEPENDENCY-EDGES
    it(
      "creates the fixture's projects and edges through the installed plugin",
      () => {
        const projects = JSON.parse(nx(projectDirectory, cargo, ["show", "projects", "--json"]));

        // A project per crate and the workspace project, from one cargo call.
        expect([...projects].sort()).toEqual(["api", "codegen", "model", "rust", "testkit"]);
        expect(cargo.calls(projectDirectory)).toEqual([
          {
            cwd: "rust",
            args: [
              "metadata",
              "--format-version",
              "1",
              "--no-deps",
              "--manifest-path",
              "{workspaceRoot}/rust/Cargo.toml",
            ],
          },
        ]);

        // Outside the test project, like the wrapper.
        const file = join(wrapperDirectory, "graph.json");
        nx(projectDirectory, cargo, ["graph", `--file=${file}`]);
        const dependencies: Record<string, { source: string; target: string }[]> = JSON.parse(
          readFileSync(file, "utf8"),
        ).graph.dependencies;
        const edges = Object.values(dependencies)
          .flat()
          .map((edge) => [edge.source, edge.target]);
        expect(edges).toEqual(
          expect.arrayContaining([
            ["api", "model"],
            ["api", "codegen"],
            ["api", "testkit"],
            ["rust", "api"],
            ["rust", "codegen"],
            ["rust", "model"],
            ["rust", "testkit"],
          ]),
        );
        expect(edges).toHaveLength(7);
      },
      HARNESS_TIMEOUT,
    );

    // @mara verifies REQ-INFERRED-TARGETS
    // @mara verifies REQ-NO-RUST-TASK-DEPS
    it(
      "infers the targets through the installed plugin, with no task dependencies but those on the lockfile task",
      () => {
        const show = (project: string) =>
          JSON.parse(nx(projectDirectory, cargo, ["show", "project", project, "--json"])).targets;
        const api = show("api");
        const rust = show("rust");

        expect(Object.keys(api)).toEqual([
          "build",
          "check",
          "lint",
          "test",
          "fmt-check",
          "fmt",
          "nx-release-publish",
        ]);
        expect(Object.keys(rust)).toEqual(["doc", "lockfile", "audit", "update"]);
        const cached = ["build", "check", "lint", "test", "fmt-check", "doc"];
        for (const [name, target] of [...Object.entries(api), ...Object.entries(rust)]) {
          expect({ name, target }).toMatchObject({
            name,
            target: {
              executor:
                name === "lockfile"
                  ? lockfileExecutor
                  : name === "nx-release-publish"
                    ? releasePublishExecutor
                    : name === "build" || name === "doc"
                      ? cargoOutputsExecutor
                      : cargoExecutor,
              cache: cached.includes(name),
            },
          });
          expect({ name, dependsOn: (target as { dependsOn?: unknown }).dependsOn }).toEqual({
            name,
            dependsOn: cached.includes(name) && name !== "fmt-check" ? [lockfileTask] : undefined,
          });
        }

        // Nx builds the task graph without running a task.
        const file = join(wrapperDirectory, "tasks.json");
        nx(projectDirectory, cargo, ["run-many", "-t", "build", "test", "lint", `--graph=${file}`]);
        const { tasks } = JSON.parse(readFileSync(file, "utf8"));
        expect(Object.keys(tasks.tasks)).toHaveLength(13);
        const dependencies = tasks.dependencies as Record<string, (string | { id: string })[]>;
        for (const [task, on] of Object.entries(dependencies)) {
          expect({
            task,
            on: on.map((dependency) =>
              typeof dependency === "string" ? dependency : dependency.id,
            ),
          }).toEqual({ task, on: task === "rust:lockfile" ? [] : ["rust:lockfile"] });
        }
      },
      HARNESS_TIMEOUT,
    );

    it(
      "declares inputs that Nx resolves, with the installed plugin's npm node in the keys",
      () => {
        const api = JSON.parse(nx(projectDirectory, cargo, ["show", "project", "api", "--json"]));

        // pnpm-lock.yaml lists the installed plugin, so Nx has a node for it.
        expect(api.targets.test.inputs).toContainEqual({
          externalDependencies: ["@convesoft/nx-rust"],
        });
        expect(api.targets.test.options).not.toHaveProperty("pluginVersion");
        const inputs = JSON.parse(
          nx(projectDirectory, cargo, ["show", "target", "inputs", "api:test", "--json"]),
        );
        expect(inputs.external).toContain("npm:@convesoft/nx-rust");
        expect(inputs.external.every((node: string) => node.startsWith("npm:"))).toBe(true);
        expect(inputs.environment).toEqual(
          expect.arrayContaining(["RUSTFLAGS", "CARGO_BUILD_WARNINGS", "NX_RUST_RUN_ID"]),
        );
        // One runtime input, the toolchain command, checked by what it prints
        // as Nx runs it: the compiler's version, every profile and target
        // variable whole, and the line after them.
        expect(inputs.runtime).toHaveLength(1);
        const [toolchain] = inputs.runtime as string[];
        const printed = spawnSync("sh", ["-c", toolchain], {
          cwd: projectDirectory,
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(
                ([name]) => !/^CARGO_(PROFILE|TARGET)_/.test(name),
              ),
            ),
            CARGO_PROFILE_DEV_DEBUG: "1\nCARGO_PROFILE_DEV_OPT_LEVEL=3 ",
          },
          encoding: "utf8",
        }).stdout;
        expect(printed).toMatch(/^rustc \d+\.\d+\.\d+/);
        expect(printed).toMatch(/^host: /m);
        expect(
          printed.endsWith(
            "\nCARGO_PROFILE_DEV_DEBUG=1\\nCARGO_PROFILE_DEV_OPT_LEVEL=3 \nend of variables\n",
          ),
        ).toBe(true);
        expect(inputs.files).toEqual(
          expect.arrayContaining([
            "rust/Cargo.toml",
            "rust/crates/api/Cargo.toml",
            "rust/crates/model/Cargo.toml",
          ]),
        );
        // Cargo.lock reaches the key through the crate's digest only.
        expect(inputs.files).not.toContain("rust/Cargo.lock");
      },
      HARNESS_TIMEOUT,
    );

    it(
      "logs the cargo invocations in the fixture",
      () => {
        const metadata = JSON.parse(
          execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
            cwd: join(projectDirectory, "rust"),
            env: cargo.environment(testEnvironment()),
            encoding: "utf8",
          }),
        );

        expect(metadata.packages.map((p: { name: string }) => p.name).sort()).toEqual([
          "api",
          "codegen",
          "model",
          "testkit",
        ]);
        expect(cargo.calls(projectDirectory)).toEqual([
          { cwd: "rust", args: ["metadata", "--no-deps", "--format-version", "1"] },
        ]);
      },
      HARNESS_TIMEOUT,
    );

    // The installed package reads the Nx majors it supports from its own
    // package.json. A copy of Nx that gives the next major as its version,
    // linked in place of the installed one, shows what it does with a newer
    // Nx; the variable lets it continue.
    describe("with an Nx major newer than its peer dependency range names", () => {
      const major = Number(NX_VERSION.split(".")[0]);
      const newer = `${major + 1}.0.0`;
      const fakeDirectory = join(process.cwd(), "tmp", "nx-newer");
      let link: string;
      let installedNx: string;

      beforeAll(() => {
        link = join(projectDirectory, "node_modules", "nx");
        installedNx = readlinkSync(link);
        rmSync(fakeDirectory, { recursive: true, force: true });
        const copy = fakeNxPackage(fakeDirectory, newer);
        rmSync(link);
        symlinkSync(copy, link, "dir");
      });

      afterAll(() => {
        rmSync(link, { force: true });
        symlinkSync(installedNx, link, "dir");
        rmSync(fakeDirectory, { recursive: true, force: true });
      });

      /** Runs the linked Nx, which pnpm's `nx` command would bypass. */
      function newerNx(env: Record<string, string> = {}) {
        const result = spawnSync(
          process.execPath,
          [
            join(projectDirectory, "node_modules", "nx", "dist", "bin", "nx.js"),
            "show",
            "projects",
          ],
          {
            cwd: projectDirectory,
            env: { ...cargo.environment(testEnvironment()), NX_TUI: "false", ...env },
            encoding: "utf8",
          },
        );
        return {
          status: result.status,
          output: withoutColours(`${result.stdout}${result.stderr}`),
        };
      }

      const untested = `nx-rust has not been checked with Nx ${newer}, which is installed in this repository: this version of @convesoft/nx-rust supports Nx ${major}.`;

      it(
        "stops graph creation, naming the version found and the supported major",
        () => {
          const { status, output } = newerNx();

          expect(status).toBe(1);
          expect(output).toContain(untested);
          expect(output).toContain("NX_RUST_ALLOW_UNSUPPORTED_NX=true");
        },
        HARNESS_TIMEOUT,
      );

      it(
        "continues with a warning when NX_RUST_ALLOW_UNSUPPORTED_NX is true",
        () => {
          const { status, output } = newerNx({ NX_RUST_ALLOW_UNSUPPORTED_NX: "true" });

          expect(status).toBe(0);
          expect(output).toContain(untested);
          expect(output).toContain("It continues because NX_RUST_ALLOW_UNSUPPORTED_NX is true");
          expect(output).toContain("api");
        },
        HARNESS_TIMEOUT,
      );
    });

    // Cargo compatibility, as far as tasks that run one cargo call each show
    // it: the test project becomes a git repository of its own, with the
    // ignore rules of a real one.
    describe("when Nx runs the inferred targets", () => {
      const rustFolder = () => join(projectDirectory, "rust");
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=nx-rust e2e",
            "-c",
            "user.email=e2e@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          { cwd: projectDirectory, encoding: "utf8" },
        );
      // The plain cargo commands that do what `nx run-many -t build test lint`
      // does: under workspace-build, which the fixture uses, its commands
      // select the whole workspace.
      const plainCargo = () =>
        [
          ["build", "--workspace"],
          ["test", "--workspace"],
          ["clippy", "--all-targets", "--workspace"],
        ].map((args) => {
          const result = spawnSync("cargo", args, {
            cwd: rustFolder(),
            env: cargo.environment(testEnvironment()),
            encoding: "utf8",
          });
          return { args, status: result.status, output: `${result.stdout}${result.stderr}` };
        });
      const compiles = /^\s*(Compiling|Checking) /m;

      beforeAll(() => {
        installFixture(projectDirectory, "subfolder-workspace", {
          ".gitignore": "node_modules/\n.nx/cache\n.nx/workspace-data\ntarget/\n",
        });
        cargo.placeIn(join(projectDirectory, "node_modules", ".bin"));
        git("init", "--quiet");
        git("add", "--all");
        git("commit", "--quiet", "--message", "The fixture");
      });

      afterAll(() => rmSync(join(projectDirectory, ".git"), { recursive: true, force: true }));

      it(
        "runs a target through the installed plugin's executor",
        () => {
          const output = withoutColours(
            nx(projectDirectory, cargo, ["run", "api:build", "--output-style=static"]),
          );

          expect(output).toContain("Compiling api v0.1.0");
          expect(output).toContain("Successfully ran target build for project api");
          expect(cargo.calls(projectDirectory)).toEqual([
            readRustWorkspace,
            updateRustLockfile,
            reportRustDirectories,
            reportRustDirectories,
            reportRustDirectories,
            listRustMembers,
            {
              cwd: "rust",
              args: workspaceArgs("build"),
            },
          ]);
        },
        HARNESS_TIMEOUT,
      );

      // @mara verifies REQ-CACHE-OUTPUTS
      it(
        "restores a cached task from the cache, running no cargo build",
        () => {
          cargo.clear();
          const output = withoutColours(
            nx(projectDirectory, cargo, ["run", "api:build", "--output-style=static"]),
          );

          expect(output).toMatch(
            /nx run api:build\s+\[(local cache|existing outputs match the cache, left as is)\]/,
          );
          // The lockfile task, which is not cached, runs in every run, and
          // the key asks cargo for the artifact directory.
          expect(cargo.calls(projectDirectory)).toEqual([
            readRustWorkspace,
            updateRustLockfile,
            reportRustDirectories,
          ]);
        },
        HARNESS_TIMEOUT,
      );

      // @mara verifies REQ-UNKNOWN-OPTIONS
      it(
        "ignores options that the executor does not know and says they came from the command line",
        () => {
          // The installed plugin's preTasksExecution hook records the
          // command, and its executor reads the schema beside it.
          const output = withoutColours(
            nx(projectDirectory, cargo, [
              "run",
              "api:build",
              "--output-style=static",
              "--coverage",
              "--allTargets",
            ]),
          );

          expect(output).toContain(
            "api:build: ignoring option `coverage`, passed on the command line. Remove it, or check its spelling.",
          );
          expect(output).toContain(
            "api:build: ignoring option `allTargets`, which this target does not take, passed on the command line. Remove it.",
          );
          // Words after -- reach the task as positional arguments, which the
          // executor compares with Nx's own parse of the command line.
          const positional = withoutColours(
            nx(projectDirectory, cargo, [
              "run",
              "api:build",
              "--output-style=static",
              "--",
              "3000",
            ]),
          );
          expect(positional).toContain(
            'api:build: ignoring the positional arguments ["3000"] (option `_`), passed on the command line. Remove them.',
          );
          expect(cargo.calls(projectDirectory)).toEqual([
            readRustWorkspace,
            updateRustLockfile,
            reportRustDirectories,
            reportRustDirectories,
            reportRustDirectories,
            listRustMembers,
            {
              cwd: "rust",
              args: workspaceArgs("build"),
            },
            readRustWorkspace,
            updateRustLockfile,
            reportRustDirectories,
            reportRustDirectories,
            reportRustDirectories,
            listRustMembers,
            {
              cwd: "rust",
              args: workspaceArgs("build"),
            },
          ]);
        },
        HARNESS_TIMEOUT,
      );

      // Without Nx's cache, which would restore the tasks instead of running cargo.
      // @mara verifies REQ-CARGO-UNCHANGED
      it(
        "shares its builds with plain cargo in both orders",
        () => {
          // Nx first, then plain cargo, which finds nothing to compile.
          nx(projectDirectory, cargo, [
            "run-many",
            "-t",
            "build",
            "test",
            "lint",
            "--skip-nx-cache",
          ]);
          for (const result of plainCargo()) {
            expect(result).toEqual({ ...result, status: 0 });
            expect(result.output).not.toMatch(compiles);
          }

          // Plain cargo from scratch, then Nx, whose tasks compile nothing.
          execFileSync("cargo", ["clean"], {
            cwd: rustFolder(),
            env: cargo.environment(testEnvironment()),
          });
          for (const result of plainCargo()) {
            expect(result).toEqual({ ...result, status: 0 });
          }
          cargo.clear();
          const output = withoutColours(
            nx(projectDirectory, cargo, [
              "run-many",
              "-t",
              "build",
              "test",
              "lint",
              "--skip-nx-cache",
              "--output-style=static",
            ]),
          );
          expect(output).toContain("Successfully ran targets build, test, lint for 4 projects");
          // Only the test binaries' step compiles what plain cargo test builds
          // otherwise: codegen, which api's build script uses and whose
          // library only its doctests need besides, and api.
          const compiled = [...output.matchAll(/^\s*(?:Compiling|Checking) (\S+) /gm)].map(
            (match) => match[1],
          );
          expect([...new Set(compiled)].sort()).toEqual(["api", "codegen"]);
          for (const crate of ["api", "codegen", "model", "testkit"]) {
            for (const target of ["build", "lint"]) {
              expect({
                task: `${crate}:${target}`,
                compiled: compiles.test(taskOutput(output, `${crate}:${target}`)),
              }).toEqual({
                task: `${crate}:${target}`,
                compiled: false,
              });
            }
          }
          // The tasks of each target shared their commands, which found
          // everything up to date.
          expect(
            cargo
              .calls(projectDirectory)
              .filter((call) => ["build", "test", "clippy"].includes(call.args[0]))
              .map((call) => withoutRunner(call.args.join(" ")))
              .sort(),
          ).toEqual(
            [
              workspaceArgs("build").join(" "),
              workspaceArgs("clippy").join(" "),
              ...workspaceTestSteps(),
            ].sort(),
          );
        },
        HARNESS_TIMEOUT,
      );

      // @mara verifies REQ-NO-MANIFEST-WRITES
      it(
        "leaves no file changed or new in the repository",
        () => {
          nx(projectDirectory, cargo, [
            "run-many",
            "-t",
            "build",
            "check",
            "lint",
            "test",
            "fmt-check",
            "fmt",
            "doc",
            "update",
          ]);

          expect(git("status", "--porcelain", "--untracked-files=all")).toEqual("");
        },
        HARNESS_TIMEOUT,
      );

      // @mara verifies REQ-EXTERNAL-DEPS
      it(
        "brings a stale Cargo.lock up to date through the lockfile task, and fails instead in locked mode, changing nothing",
        () => {
          const lockfile = join(rustFolder(), "Cargo.lock");
          const manifest = join(rustFolder(), "crates", "model", "Cargo.toml");
          const before = readFileSync(lockfile, "utf8");
          try {
            // model now depends on codegen, which its lockfile entry lacks.
            writeFileSync(
              manifest,
              `${readFileSync(manifest, "utf8")}\n[dependencies]\ncodegen = { path = "../codegen" }\n`,
            );
            cargo.clear();
            const failed = nxResult(projectDirectory, cargo, ["run", "model:check"], {
              NX_RUST_LOCKED: "true",
            });

            expect(failed.status).toBe(1);
            expect(failed.output).toContain("--locked");
            expect(readFileSync(lockfile, "utf8")).toBe(before);
            expect(cargo.calls(projectDirectory)).toEqual([
              readRustWorkspace,
              { cwd: "rust", args: ["update", "--workspace", "--locked"] },
            ]);

            cargo.clear();
            const updated = nxResult(projectDirectory, cargo, ["run", "model:check"]);

            expect(updated.status).toBe(0);
            expect(readFileSync(lockfile, "utf8")).not.toBe(before);
            expect(cargo.calls(projectDirectory)).toEqual([
              readRustWorkspace,
              updateRustLockfile,
              listRustMembers,
              {
                cwd: "rust",
                args: workspaceArgs("check"),
              },
            ]);
            // Cargo calls the lockfile current now.
            execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
              cwd: rustFolder(),
              env: testEnvironment(),
              stdio: "pipe",
            });
          } finally {
            git("checkout", "--", "rust");
          }
        },
        HARNESS_TIMEOUT,
      );

      it(
        "runs a cached task in a run that excludes task dependencies, and a normal run then restores its own result",
        () => {
          const hit =
            /nx run model:check\s+\[(local cache|existing outputs match the cache, left as is)\]/;
          expect(nxResult(projectDirectory, cargo, ["run", "model:check"]).status).toBe(0);
          for (const args of [
            ["run", "model:check", "--exclude-task-dependencies"],
            ["run-many", "-t", "check", "-p", "model", "--excludeTaskDependencies"],
          ]) {
            cargo.clear();
            const excluded = nxResult(projectDirectory, cargo, args);

            expect({ args, status: excluded.status }).toEqual({ args, status: 0 });
            expect(excluded.output).not.toMatch(hit);
            expect(cargo.calls(projectDirectory)).toEqual([
              readRustWorkspace,
              listRustMembers,
              {
                cwd: "rust",
                args: workspaceArgs("check"),
              },
            ]);
          }
          const normal = nxResult(projectDirectory, cargo, ["run", "model:check"]);
          expect(normal.output).toMatch(hit);
        },
        HARNESS_TIMEOUT,
      );
    });

    // Even when the daemon logs the warning, the installed executor must
    // find it in the project's metadata.
    describe("when no ignore file covers Cargo's directory", () => {
      beforeAll(() => {
        installFixture(projectDirectory, "subfolder-workspace", { ".gitignore": null });
      });

      it(
        "prints graph creation's warning again in a task's output with the Nx daemon on",
        () => {
          const env = nxEnvironment(cargo, { NX_DAEMON: "true" });
          try {
            const result = spawnSync(
              process.execPath,
              [nxScript(projectDirectory), "run", "api:fmt-check", "--output-style=static"],
              { cwd: projectDirectory, env, encoding: "utf8" },
            );
            const output = withoutColours(`${result.stdout}${result.stderr}`);

            expect(result.status).toBe(0);
            expect(
              output.split(
                "nx-rust: rust/target, Cargo's build and artifact directory of the Cargo workspace in rust, lies inside the repository",
              ),
            ).toHaveLength(2);
            expect(output).toContain(
              "Add the line /rust/target/ to the .gitignore at the repository root.",
            );
          } finally {
            spawnSync(process.execPath, [nxScript(projectDirectory), "daemon", "--stop"], {
              cwd: projectDirectory,
              env,
            });
          }
        },
        HARNESS_TIMEOUT,
      );
    });

    // The executor checks for missing tools before Cargo runs.
    describe("when the tool that a task runs is missing", () => {
      beforeAll(() => {
        installFixture(projectDirectory, "subfolder-workspace");
      });

      // @mara verifies REQ-DIAGNOSTICS
      it(
        "fails audit before cargo runs, naming the tool, the target and how to get it",
        () => {
          // An empty PATH and Cargo home hide the tools that the machine has,
          // so the test runs the linked Nx itself, which pnpm finds on PATH.
          const tools = new ToolFolders();
          try {
            const result = spawnSync(
              process.execPath,
              [
                join(projectDirectory, "node_modules", "nx", "dist", "bin", "nx.js"),
                "run",
                "rust:audit",
                "--output-style=static",
              ],
              {
                cwd: projectDirectory,
                env: { ...cargo.environment(testEnvironment(tools.env())), NX_TUI: "false" },
                encoding: "utf8",
              },
            );
            const output = withoutColours(`${result.stdout}${result.stderr}`);

            expect(result.status).toBe(1);
            expect(output).toContain(
              "rust:audit: cargo-audit is not installed, but the audit target of the Cargo workspace in rust needs it. Install it with `cargo install --locked cargo-audit` (https://crates.io/crates/cargo-audit).",
            );
            expect(
              cargo.calls(projectDirectory).filter((call) => call.args[0] !== "metadata"),
            ).toEqual([]);
            expect(readdirSync(tools.path)).toEqual([]);
            expect(readdirSync(join(tools.cargoHome, "bin"))).toEqual([]);
          } finally {
            tools.remove();
          }
        },
        HARNESS_TIMEOUT,
      );
    });
  });

  // Nx resolves the version actions that each crate's project names through
  // the installed package;
  // release-version.spec.ts checks what they do.
  describe("with crates configured for Nx release", () => {
    const gitConfig = join(process.cwd(), "tmp", "release-gitconfig");
    // An empty Cargo home of the test's own, offline: the lockfile step's
    // `cargo update --workspace` reaches no registry, which the fixture,
    // locking path packages only, does not need.
    const cargoHome = join(process.cwd(), "tmp", "release-cargo-home");
    // Also for the commit and the tag that Nx makes.
    const gitVariables = {
      GIT_AUTHOR_NAME: "nx-rust e2e",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "nx-rust e2e",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: projectDirectory,
        env: testEnvironment(gitVariables),
        encoding: "utf8",
      });

    beforeAll(() => {
      writeFileSync(gitConfig, "");
      mkdirSync(cargoHome, { recursive: true });
      installFixture(projectDirectory, "release-crates");
      cargo.placeIn(join(projectDirectory, "node_modules", ".bin"));
      git("init", "--quiet", "--initial-branch=main");
      git("add", "--all");
      git("commit", "--quiet", "--message", "The fixture");
    });

    afterAll(() => {
      rmSync(join(projectDirectory, ".git"), { recursive: true, force: true });
      rmSync(gitConfig, { force: true });
      rmSync(cargoHome, { recursive: true, force: true });
    });

    // @mara verifies REQ-RELEASE
    it(
      "versions a crate and its dependents with the installed version actions, and Nx commits and tags them",
      () => {
        const result = spawnSync(
          process.execPath,
          [nxScript(projectDirectory), "release", "version", "patch", "--projects", "base"],
          {
            cwd: projectDirectory,
            env: nxEnvironment(cargo, {
              ...gitVariables,
              CARGO_HOME: cargoHome,
              CARGO_NET_OFFLINE: "true",
            }),
            encoding: "utf8",
          },
        );
        const output = withoutColours(`${result.stdout}${result.stderr}`);

        expect({ status: result.status, output }).toEqual({
          status: 0,
          output: expect.any(String),
        });
        expect(output).toContain(
          "base ✍️  New version 0.1.1 written to manifest: rust/crates/base/Cargo.toml",
        );
        expect(output).toContain(
          'normal-user ❓ Applied semver relative bump "patch", because a dependency was bumped, to get new version 0.1.1',
        );
        expect(
          readFileSync(
            join(projectDirectory, "rust", "crates", "normal-user", "Cargo.toml"),
            "utf8",
          ),
        ).toContain('name = "normal-user"\nversion = "0.1.1"\n');
        expect(output).toContain("Updated rust/Cargo.lock with cargo update --workspace");
        expect(git("show", "--name-only", "--format=", "HEAD")).toContain("rust/Cargo.lock");
        expect(git("status", "--porcelain").trim()).toBe("");
        expect(git("tag", "--list", "base@*").trim()).toBe("base@0.1.1");
      },
      HARNESS_TIMEOUT,
    );
  });

  // The installed package lays target tables over the inferred targets and
  // compares its entries in nx.json through parts of the installed Nx.
  describe("with settings in Cargo.toml and nx.json", () => {
    beforeAll(() => {
      installFixture(projectDirectory, "subfolder-workspace", {
        "rust/Cargo.toml": (manifest) =>
          `${manifest}\n[workspace.metadata.nx]\nnamePrefix = "be-"\ntags = ["lang:rust"]\n\n[workspace.metadata.nx.targets.test]\ninputs = ["...", { env = "DATABASE_URL" }]\noptions = { noDefaultFeatures = true }\n`,
        "rust/crates/model/Cargo.toml": (manifest) =>
          `${manifest}\n[package.metadata.nx]\nname = "backend"\n`,
      });
    });

    // @mara verifies REQ-METADATA-OVERRIDES
    it(
      "names the projects and applies the tables through the installed plugin",
      () => {
        const projects = JSON.parse(nx(projectDirectory, cargo, ["show", "projects", "--json"]));
        const api = JSON.parse(
          nx(projectDirectory, cargo, ["show", "project", "be-api", "--json"]),
        );

        expect([...projects].sort()).toEqual([
          "backend",
          "be-api",
          "be-codegen",
          "be-testkit",
          "rust",
        ]);
        expect(api.tags).toEqual(["lang:rust"]);
        // "..." keeps the inferred inputs and adds the table's.
        expect(api.targets.test.inputs.slice(0, 2)).toEqual(["default", "^default"]);
        expect(api.targets.test.inputs.at(-1)).toEqual({ env: "DATABASE_URL" });
        // Checked against the schema that the installed package's executors.json names.
        expect(api.targets.test.options).toMatchObject({ noDefaultFeatures: true });
      },
      HARNESS_TIMEOUT,
    );

    it(
      "fails graph creation when two entries split a workspace between them",
      () => {
        writeFileSync(
          join(projectDirectory, "nx.json"),
          `${JSON.stringify({
            plugins: [
              {
                plugin: "@convesoft/nx-rust",
                include: ["rust/Cargo.toml", "rust/crates/api/**"],
              },
              {
                plugin: "@convesoft/nx-rust",
                include: [
                  "rust/crates/model/**",
                  "rust/crates/codegen/**",
                  "rust/crates/testkit/**",
                ],
              },
            ],
          })}\n`,
        );

        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          [nxScript(projectDirectory), "show", "projects"],
          { cwd: projectDirectory, env: nxEnvironment(cargo), encoding: "utf8" },
        );

        expect(status).toBe(1);
        // Each workspace belongs to one entry.
        expect(withoutColours(`${stdout}${stderr}`)).toContain(
          "nx-rust: the entries plugins[0] and plugins[1] of @convesoft/nx-rust in nx.json both receive manifests of the Cargo workspace in rust/ (plugins[0] receives rust/Cargo.toml and 1 more of its manifests, plugins[1] receives rust/crates/codegen/Cargo.toml and 2 more of its manifests)",
        );
      },
      HARNESS_TIMEOUT,
    );
  });

  // init adds an empty target default for each of the plugin's executors
  // that nx.json lacks, so that entries keyed by a target name or by another
  // executor keep to the JS projects, and leaves every existing entry alone.
  // A real nx add runs where its own part is what the test checks: the
  // install, a second nx add that finds the plugin installed, and the
  // failure of init. The other cases run the installed init generator, which
  // nx add runs with the same options, none.
  describe("nx add in a repository with targetDefaults", () => {
    /** A JS project beside the crates, with a build that target defaults reach. */
    const web = {
      "web/project.json": `${JSON.stringify({ name: "web", targets: { build: { executor: "nx:noop" } } })}\n`,
    };
    /** A target default keyed by a target name, as JS repositories have it. */
    const buildDefault = {
      build: { cache: true, dependsOn: ["^build"], inputs: ["default", "^default"] },
    };

    /** Installs the fixture with `targetDefaults` in an nx.json without the plugin. */
    function prepare(targetDefaults: object): void {
      installFixture(projectDirectory, "subfolder-workspace", {
        ...web,
        "nx.json": `${JSON.stringify({ targetDefaults }, null, 2)}\n`,
      });
    }

    function nxAdd(): { status: number | null; output: string } {
      const result = spawnSync("pnpm", ["exec", "nx", "add", pluginPackage()], {
        cwd: projectDirectory,
        env: cargo.environment(testEnvironment()),
        encoding: "utf8",
      });
      return { status: result.status, output: withoutColours(`${result.stdout}${result.stderr}`) };
    }

    /**
     * Runs the init generator of the plugin, which the first nx add of this
     * suite installed and which installFixture keeps, as nx add runs it.
     */
    function nxInit(): { status: number | null; output: string } {
      const result = spawnSync(
        process.execPath,
        [nxScript(projectDirectory), "g", "@convesoft/nx-rust:init"],
        { cwd: projectDirectory, env: nxEnvironment(cargo), encoding: "utf8" },
      );
      return { status: result.status, output: withoutColours(`${result.stdout}${result.stderr}`) };
    }

    const readNxJson = () => readFileSync(join(projectDirectory, "nx.json"), "utf8");
    const show = (project: string) =>
      JSON.parse(nx(projectDirectory, cargo, ["show", "project", project, "--json"])).targets;

    it("adds the entries beside a build default keyed by the target name, which then reaches only the JS project, and adds nothing when run again", () => {
      prepare(buildDefault);

      const first = nxAdd();

      expect(first.status).toBe(0);
      expect(JSON.parse(readNxJson())).toEqual({
        targetDefaults: { ...buildDefault, ...executorEntries },
        plugins: ["@convesoft/nx-rust"],
      });
      expect(first.output).toContain(addedLine(Object.keys(executorEntries)));
      expect(first.output).not.toContain("changes targets that nx-rust infers");
      // The entry keyed "build" reaches the JS project and not the crates.
      expect(show("web").build).toMatchObject(buildDefault.build);
      const api = show("api").build;
      expect(api.dependsOn).toEqual([lockfileTask]);
      expect(api.inputs).not.toEqual(buildDefault.build.inputs);

      // A second nx add finds the plugin and the entries and writes nothing.
      const before = readNxJson();
      const second = nxAdd();

      expect(second.status).toBe(0);
      expect(readNxJson()).toBe(before);
      expect(second.output).not.toContain(addedAny);
    }, 300_000);

    it("adds the entries beside entries keyed by other executors only", () => {
      const defaults = { "@nx/js:tsc": { cache: true, dependsOn: ["^build"] } };
      prepare(defaults);

      const { status, output } = nxInit();

      expect(status).toBe(0);
      expect(JSON.parse(readNxJson())).toEqual({
        targetDefaults: { ...defaults, ...executorEntries },
        plugins: ["@convesoft/nx-rust"],
      });
      expect(output).toContain(addedLine(Object.keys(executorEntries)));
    }, 300_000);

    it("keeps an entry keyed by the plugin's executor as it is, warns about it and adds the other entries", () => {
      // "..." keeps the dependency on the lockfile task, which the entry
      // would otherwise replace, an error.
      const defaults = { ...buildDefault, [cargoExecutor]: { dependsOn: ["...", "^build"] } };
      prepare(defaults);

      const { status, output } = nxInit();

      expect(status).toBe(0);
      expect(JSON.parse(readNxJson())).toEqual({
        targetDefaults: {
          ...defaults,
          [cargoOutputsExecutor]: {},
          [runExecutor]: {},
          [lockfileExecutor]: {},
          [releasePublishExecutor]: {},
        },
        plugins: ["@convesoft/nx-rust"],
      });
      expect(output).toContain(
        addedLine([cargoOutputsExecutor, runExecutor, lockfileExecutor, releasePublishExecutor]),
      );
      expect(output).toContain(
        `The targetDefaults entry "${cargoExecutor}" in nx.json changes targets that nx-rust infers:`,
      );
      expect(output).not.toContain('The targetDefaults entry "build"');
    }, 300_000);

    it("stops and leaves nx.json unchanged for an entry keyed by the plugin's executor that turns on caching", () => {
      prepare({ ...buildDefault, [cargoExecutor]: { cache: true } });
      const before = readNxJson();

      const { status, output } = nxAdd();

      expect(status).toBe(1);
      expect(output).toContain(
        `The targetDefaults entry "${cargoExecutor}" in nx.json changes targets that nx-rust infers:`,
      );
      expect(output).toContain("nx.json is unchanged.");
      expect(readNxJson()).toBe(before);
    }, 300_000);
  });
});

/**
 * Runs the test project's Nx with the cargo wrapper first on `PATH` and
 * returns its standard output.
 */
function nx(projectDirectory: string, cargo: CargoWrapper, args: string[]): string {
  return execFileSync(process.execPath, [nxScript(projectDirectory), ...args], {
    cwd: projectDirectory,
    env: nxEnvironment(cargo),
    encoding: "utf8",
  });
}

/**
 * Runs the test project's Nx like {@link nx}, with static output and the
 * variables of `env` added, and returns its status and output, without
 * colours, also when it fails.
 */
function nxResult(
  projectDirectory: string,
  cargo: CargoWrapper,
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [nxScript(projectDirectory), "--output-style=static", ...args],
    { cwd: projectDirectory, env: nxEnvironment(cargo, env), encoding: "utf8" },
  );
  return { status: result.status, output: withoutColours(`${result.stdout}${result.stderr}`) };
}

/**
 * The script of the test project's Nx command line, which the tests run with
 * this Node rather than through `pnpm exec nx`: each of those calls would
 * start pnpm first, and only `nx add` needs pnpm around it.
 */
function nxScript(projectDirectory: string): string {
  const nxPackage = join(projectDirectory, "node_modules", "nx");
  const bin: string = JSON.parse(readFileSync(join(nxPackage, "package.json"), "utf8")).bin.nx;
  return join(nxPackage, bin);
}

/**
 * The environment of the test project's Nx, with the cargo wrapper first on
 * `PATH` and the variables of `env` added. Without `pnpm exec`, `INIT_CWD`
 * would be the one that the package manager of the outer run set, which
 * overrides the folder of Nx's generators, so it is left out and Nx takes
 * its own folder instead, as under `pnpm exec`.
 */
function nxEnvironment(
  cargo: CargoWrapper,
  env: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return cargo.environment(testEnvironment({ NX_TUI: "false", INIT_CWD: undefined, ...env }));
}

/**
 * Maps the path of each file below `directory`, relative to it, to the SHA-256
 * digest of its contents. A `node_modules` folder directly below `directory`
 * is left out: pnpm writes the commands of an installed package's
 * dependencies there, such as those of its peer dependency nx, and the
 * package does not contain it.
 */
function fileDigests(directory: string): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const file = relative(directory, path);
    if (entry.isFile() && !file.startsWith(`node_modules${sep}`)) {
      digests[file] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return digests;
}

/**
 * Creates an empty Nx workspace by hand and installs Nx into it.
 *
 * `create-nx-workspace` is not used. It takes another path when it finds a
 * coding agent in the environment, and on that path it runs `git add` and
 * `git commit --amend` in the test project, which lies inside this repository.
 * Written by hand, the workspace is the same for every caller, nothing runs
 * git, and Nx has the version this repository uses instead of the latest one.
 *
 * @returns The directory where the test project was created
 */
function createTestProject() {
  const projectDirectory = join(process.cwd(), "tmp", "test-project");

  // Ensure projectDirectory is empty
  rmSync(projectDirectory, {
    recursive: true,
    force: true,
  });
  mkdirSync(projectDirectory, {
    recursive: true,
  });

  const packageJson = {
    name: "test-project",
    version: "0.0.0",
    private: true,
    devDependencies: { nx: NX_VERSION },
  };
  writeFileSync(
    join(projectDirectory, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
  );
  writeFileSync(join(projectDirectory, "nx.json"), "{}\n");
  // pnpm refuses to add a package while a build script is neither allowed nor
  // denied, so the one build script of this workspace is decided here.
  writeFileSync(join(projectDirectory, "pnpm-workspace.yaml"), "allowBuilds:\n  nx: true\n");

  // In CI pnpm expects a lockfile, and a new workspace has none. Nx's
  // postinstall loads Nx, so the install gets the environment of every other
  // command in the test project.
  execSync("pnpm install --no-frozen-lockfile", {
    cwd: projectDirectory,
    stdio: "inherit",
    env: testEnvironment(),
  });
  console.log(`Created test project in "${projectDirectory}"`);

  return projectDirectory;
}
