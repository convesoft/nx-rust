import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failedInputWarnings } from "../src/executors/runtime-input-check";
import { clippyConfigurationCommand } from "../src/graph/clippy-input";
import { toolchainCommand, variablesEnd } from "../src/graph/inputs";
import { shellQuote } from "../src/graph/artifact-kinds";
import { inputRecordRoot, recordedInput, scriptInputCommand } from "../src/graph/script-input";
import {
  expectStatus,
  findExecutable,
  FixtureWorkspace,
  HARNESS_TIMEOUT,
  testEnvironment,
} from "./harness";

// The failure branch of the plugin's script inputs and the executor's
// warning about it, and the variables of the toolchain command (nxr-aqgka5).
// cache-keys.spec.ts checks the keys that Nx's own hasher computes from them.

/** A value that never repeats, as `od` prints it or as the shell's own fallback does. */
const randomValue = "(( [0-9a-f]{2}){16}|[0-9a-f]{32})";

/** What a script input prints where its script cannot run or fails: the line that says so on a line of its own, and a random value. */
const failedOutput = new RegExp(
  `^\\n@convesoft/nx-rust: this runtime input failed\\n${randomValue}\\n$`,
);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nx-rust-runtime-inputs-"));
  mkdirSync(join(root, "repo/rust"), { recursive: true });
  writeFileSync(
    join(root, "ok.js"),
    'process.stdout.write(`ok ${process.argv[2]}\\n`); process.stderr.write("a warning\\n");\n',
  );
  writeFileSync(join(root, "throws.js"), 'throw new Error("the script broke");\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Runs `command` in the repository root as Nx runs a runtime input, with `env`. */
function evaluate(command: string, env: Record<string, string | undefined> = {}) {
  return spawnSync("sh", ["-c", command], {
    cwd: join(root, "repo"),
    env: testEnvironment(env),
    encoding: "utf8",
  });
}

// Nx combines runtime inputs in the order of their commands, which begin with
// the record's path.
// @mara verifies ADR-DECLARED-INPUTS
it("starts a runtime input alike wherever Node and the plugin are installed", () => {
  const start = (node: string, plugin: string, file = "a.toml") => {
    const command = scriptInputCommand(join(plugin, "src", "graph", "print.js"), file);
    const moved = command.split(shellQuote(process.execPath)).join(shellQuote(node));
    return recordedInput("rust", "build", moved, { node, plugin }).split("; ")[0];
  };
  const here = start("/usr/bin/node", "/work/one/node_modules/@convesoft/nx-rust");
  expect(start("/opt/it's/node", "/home/it's/two/nx-rust")).toBe(here);
  expect(start("/usr/bin/node", "/work/one/node_modules/@convesoft/nx-rust", "b.toml")).not.toBe(
    here,
  );
});

// @mara verifies REQ-TOOLCHAIN-KEY
it("records completion after Clippy fails to enter a missing workspace", () => {
  const records = join(root, "repo", inputRecordRoot, "probe");
  mkdirSync(records, { recursive: true });
  const command = recordedInput("rust", "lint", clippyConfigurationCommand("gone", ["here"]));
  const run = evaluate(command, { NX_RUST_COMMAND_ID: "probe" });
  expectStatus(run, 0);
  expect(run.stdout).toMatch(new RegExp(randomValue));
  expect(readdirSync(records)).toHaveLength(1);
});

describe("a runtime input that runs a script of the plugin", () => {
  it("prints what the script prints and nothing of its standard error where it succeeds", () => {
    const run = evaluate(scriptInputCommand(join(root, "ok.js"), "rust"));
    expectStatus(run, 0);
    expect(run.stdout).toBe("ok rust\n");
    expect(run.stderr).toBe("");
  });

  it("prints the line of a failure and a new random value, with status 0, where the script fails or cannot run", () => {
    for (const script of [join(root, "throws.js"), join(root, "missing.js")]) {
      const first = evaluate(scriptInputCommand(script, "rust"));
      expectStatus(first, 0);
      expect(first.stdout).toMatch(failedOutput);
      expect(first.stderr).toBe("");
      expect(evaluate(scriptInputCommand(script, "rust")).stdout).not.toBe(first.stdout);
    }
  });
});

describe("the warning of the executor about a failing runtime input", () => {
  const env = () => testEnvironment();

  it("names the command and what its script wrote to standard error", () => {
    const throws = scriptInputCommand(join(root, "throws.js"), "rust");
    const missing = scriptInputCommand(join(root, "missing.js"), "rust");
    const warnings = failedInputWarnings(
      "api:build",
      ["default", { runtime: throws }, { env: "CC" }, { runtime: missing }],
      join(root, "repo"),
      env(),
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^api:build: a runtime input that @convesoft\/nx-rust gives/);
    expect(warnings[0]).toContain(`\n  ${throws}\n`);
    expect(warnings[0]).toContain("the script broke");
    expect(warnings[1]).toContain(`\n  ${missing}\n`);
    expect(warnings[1]).toContain("Cannot find module");
  });

  it("gives none where the script succeeds, and runs no command without the line of a failure", () => {
    const marker = join(root, "ran");
    expect(
      failedInputWarnings(
        "api:build",
        [
          { runtime: scriptInputCommand(join(root, "ok.js"), "rust") },
          { runtime: `touch '${marker}'` },
          { runtime: toolchainCommand("rust") },
        ],
        join(root, "repo"),
        env(),
      ),
    ).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the variables of the toolchain command", () => {
  /** The lines that the toolchain command prints after the toolchain's versions. */
  function variables(env: Record<string, string | undefined>, nextest = false): string[] {
    const run = evaluate(toolchainCommand(".", undefined, false, nextest), env);
    expectStatus(run, 0);
    expect(run.stdout.endsWith(`\n${variablesEnd}\n`)).toBe(true);
    return run.stdout.split("\n").filter((line) => /^(CARGO_|NEXTEST_|OTHER)/.test(line));
  }

  it("prints the other variables as env does, sorted bytewise, without CARGO_TARGET_DIR", () => {
    const env = {
      CARGO_PROFILE_RELEASE_LTO: "true",
      CARGO_PROFILE_DEV_OPT_LEVEL: "1",
      CARGO_TARGET_DIR: "out",
      CARGO_TARGET_DIR_X: "y",
      CARGO_PROFILE_a: "lower",
    };
    const listed = spawnSync(
      "sh",
      [
        "-c",
        "env | grep -E '^CARGO_(PROFILE|TARGET)_' | grep -v '^CARGO_TARGET_DIR=' | LC_ALL=C sort",
      ],
      { env: testEnvironment(env), encoding: "utf8" },
    ).stdout;
    expect(variables(env)).toEqual(listed.split("\n").filter((line) => line !== ""));
    expect(variables(env)).toEqual([
      "CARGO_PROFILE_DEV_OPT_LEVEL=1",
      "CARGO_PROFILE_RELEASE_LTO=true",
      "CARGO_PROFILE_a=lower",
      "CARGO_TARGET_DIR_X=y",
    ]);
  });
});

describe("keys with Nx's own hasher where a tool is missing or a script fails", () => {
  const flags = "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS";

  /**
   * A folder of links to the programs that graph creation, the harness and
   * the runtime inputs use, without those in `omit`, to stand for a `PATH`
   * that lists the tools a CI job allows.
   */
  function toolsWithout(omit: string[]): string {
    const folder = mkdtempSync(join(root, `tools-without-${omit.join("-") || "none"}-`));
    const path = process.env.PATH ?? "";
    for (const tool of [
      "sh",
      "env",
      "grep",
      "sort",
      "awk",
      "od",
      "git",
      "node",
      "cargo",
      "rustc",
      "rustdoc",
      "rustup",
    ]) {
      const found = findExecutable(tool, path);
      if (!omit.includes(tool) && found !== undefined) {
        symlinkSync(found, join(folder, tool));
      }
    }
    return folder;
  }

  it(
    "differ between two hashings of one state where awk, od or both are missing, or a script fails, and follow the variables where only od is missing",
    async () => {
      // A preload that makes the artifact folder script throw, and nothing else.
      const preload = join(root, "fail-artifact-folders.cjs");
      writeFileSync(
        preload,
        'if ((process.argv[1] ?? "").endsWith("print-artifact-folders.js")) throw new Error("the script broke");\n',
      );
      const cases: {
        name: string;
        omit: string[];
        env?: Record<string, string>;
        repeats: boolean;
      }[] = [
        { name: "nothing missing", omit: [], repeats: true },
        { name: "od missing", omit: ["od"], repeats: true },
        { name: "awk missing", omit: ["awk"], repeats: false },
        { name: "awk and od missing", omit: ["awk", "od"], repeats: false },
        {
          name: "a failing script, od missing",
          omit: ["od"],
          env: { NODE_OPTIONS: `--require=${preload}` },
          repeats: false,
        },
      ];
      const workspace = FixtureWorkspace.create("subfolder-workspace");
      try {
        const outcomes: Record<string, { repeats: boolean; follows: boolean }> = {};
        for (const { name, omit, env } of cases) {
          const base = { ...env, PATH: toolsWithout(omit) };
          const hash = async (value: string) =>
            (await workspace.hashTasks(["api:build"], { env: { ...base, [flags]: value } }))[
              "api:build"
            ].value;
          const first = await hash("--cfg=original");
          const again = await hash("--cfg=original");
          const changed = await hash("--cfg=changed");
          outcomes[name] = { repeats: first === again, follows: changed !== first };
        }
        expect(outcomes).toEqual(
          Object.fromEntries(cases.map(({ name, repeats }) => [name, { repeats, follows: true }])),
        );
      } finally {
        workspace.remove();
      }
    },
    HARNESS_TIMEOUT * 3,
  );
});
