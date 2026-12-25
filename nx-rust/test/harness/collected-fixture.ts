import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { diffRelativeVariables } from "../../src/executors/affected";
import {
  cargoAffectedFolder,
  type FileChanges,
  FixtureWorkspace,
  gitIn,
  initGitRepository,
  llvmTools,
  runNx,
  taskOutput,
  testEnvironment,
  writeBaselineContext,
} from "./index";

// The fixture of the specs that run the real cargo-affected. These
// runs need cargo-affected, llvm-cov and llvm-profdata (the llvm-tools
// component) and cargo-nextest; where one is missing they are skipped. The
// collections run at -j 4 with four test threads on a fixture of five small
// crates. `index.ts` leaves this module out, because importing it starts these
// tools to look for them.

function nextestInstalled(): boolean {
  return (
    spawnSync("cargo", ["nextest", "--version"], { env: testEnvironment(), stdio: "ignore" })
      .status === 0
  );
}

const affectedFolder = cargoAffectedFolder();
const llvm = llvmTools();
const llvmFolder = "folder" in llvm ? llvm.folder : undefined;
const missing = [
  ...(affectedFolder === undefined
    ? [
        "cargo-affected is not installed (on PATH, in the Cargo home or in NX_RUST_TEST_CARGO_AFFECTED)",
      ]
    : []),
  ...("problem" in llvm ? [llvm.problem] : []),
  ...(nextestInstalled() ? [] : ["cargo-nextest is not installed"]),
];
export const describeReal = missing.length === 0 ? describe : describe.skip;

/** The environment of a collection and of an Nx command, with the real tools on `PATH`. */
export function realEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = testEnvironment({ CARGO_BUILD_JOBS: "4", NEXTEST_TEST_THREADS: "4", ...extra });
  return {
    ...base,
    PATH: [affectedFolder, llvmFolder, base.PATH].filter(Boolean).join(delimiter),
  };
}

/** A copy of `affected-tests` in a git repository, with a baseline that cargo-affected collected. */
export class CollectedFixture {
  readonly workspace: FixtureWorkspace;
  readonly rust: string;
  readonly head: string;

  /**
   * @param layout `subfolder` keeps the Cargo workspace in `rust/`, below the
   *   top of the git repository; `top` moves it to the repository root.
   */
  constructor(
    readonly layout: "subfolder" | "top" = "subfolder",
    files: FileChanges = {},
  ) {
    this.workspace = FixtureWorkspace.create("affected-tests", files);
    if (layout === "top") {
      const from = join(this.workspace.root, "rust");
      for (const entry of readdirSync(from)) {
        renameSync(join(from, entry), join(this.workspace.root, entry));
      }
      rmSync(from, { recursive: true });
      this.edit("crates/app/Cargo.toml", (text) => text.replace("../../../shared", "../../shared"));
      this.edit("crates/app/tests/data.rs", (text) =>
        text.replace("../../../shared", "../../shared"),
      );
    }
    this.rust = layout === "top" ? this.workspace.root : join(this.workspace.root, "rust");
    execFileSync("cargo", ["metadata", "--format-version", "1", "--offline"], {
      cwd: this.rust,
      env: testEnvironment(),
      stdio: "ignore",
    });
    this.head = initGitRepository(this.workspace.root);
  }

  /** A path of the fixture's Cargo workspace, relative to the repository root. */
  path(inWorkspace: string): string {
    return this.layout === "top" ? inWorkspace : `rust/${inWorkspace}`;
  }

  /** The folder of the git repository. */
  get top(): string {
    return this.workspace.root;
  }

  /** Collects coverage at `HEAD` as the collection target does, and writes its record. */
  async collect(args: string[] = []): Promise<void> {
    const env = realEnv();
    const run = spawnSync(
      "cargo",
      ["affected", "collect", ...args, "--", "--workspace", "--no-fail-fast"],
      { cwd: this.rust, env: { ...env, ...diffRelativeVariables(env) }, encoding: "utf8" },
    );
    if (run.status !== 0) {
      throw new Error(`cargo affected collect failed:\n${run.stdout}${run.stderr}`);
    }
    await writeBaselineContext(
      this.workspace,
      this.rust,
      this.workspace.cargo.environment(realEnv()),
    );
  }

  write(path: string, text: string): void {
    const file = join(this.workspace.root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }

  edit(path: string, change: (text: string) => string): void {
    const file = join(this.workspace.root, path);
    writeFileSync(file, change(readFileSync(file, "utf8")));
  }

  /** Puts the files back at `HEAD`, keeping ignored files such as the baseline. */
  reset(): void {
    gitIn(this.top, ["reset", "-q", "--hard", "HEAD"]);
    gitIn(this.top, ["clean", "-q", "-fd"]);
  }

  /** Runs the tests of every crate and returns, per crate, its count and its lines. */
  async run(env: NodeJS.ProcessEnv = this.workspace.cargo.environment(realEnv())) {
    const crates = ["basics", "macros", "app", "runner", "consumer"];
    const run = await runNx(
      this.workspace,
      ["run-many", "-t", "test", "-p", crates.join(","), "--skip-nx-cache"],
      env,
    );
    if (run.status !== 0) {
      throw new Error(`The affected run failed:\n${run.output}`);
    }
    if (process.env.NX_RUST_TEST_DEBUG_AFFECTED) {
      console.log(
        run.output
          .split("\n")
          .filter((line) => /:test: (runs|no test)/.test(line))
          .join("\n"),
      );
    }
    const counts = Object.fromEntries(
      crates.map((crate) => {
        const output = taskOutput(run.output, `${crate}:test`);
        const ran = new RegExp(`${crate}:test: nextest ran (\\d+|no) tests? of ${crate}`).exec(
          output,
        );
        const none = output.includes(`${crate}:test: no test of ${crate} is selected`);
        return [
          crate,
          ran === null ? (none ? 0 : "not run") : ran[1] === "no" ? 0 : Number(ran[1]),
        ];
      }),
    );
    return { counts, output: run.output };
  }

  remove(): void {
    this.workspace.remove();
  }
}

/** Every crate's count of tests in the full suite. */
export const fullSuite = { basics: 2, macros: 1, app: 4, runner: 2, consumer: 1 };
