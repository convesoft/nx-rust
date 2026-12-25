import type { ProjectGraph } from "@nx/devkit";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dotenvProblem, readTaskDotenv } from "../src/executors/dotenv-check";
import { taskDotenvLayer } from "../src/executors/task-dotenv";
import { runDependentVariables } from "../src/executors/task-env";

// Check that a task's dotenv files give cargo the same
// values in every way of running the task, on
// files in a temporary folder and with the dotenv and dotenv-expand of this
// repository's Nx. batch-runs.spec.ts runs it through Nx, for a task on its
// own and in a batch.

const graph = {
  nodes: {
    indep: { name: "indep", type: "lib", data: { root: "crates/indep", targets: { test: {} } } },
  },
  dependencies: {},
} as unknown as ProjectGraph;

const task = {
  id: "indep:test",
  target: { project: "indep", target: "test" },
  projectRoot: "crates/indep",
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nx-rust-dotenv-check-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** The check, with the files written and `env` beside Nx's NX_LOAD_DOT_ENV_FILES. */
function check(files: Record<string, string>, env: NodeJS.ProcessEnv = {}): string | undefined {
  write(files);
  return dotenvProblem(readTaskDotenv(task, graph, root), {
    NX_LOAD_DOT_ENV_FILES: "true",
    ...env,
  });
}

function freshCheck(
  files: Record<string, string>,
  env: NodeJS.ProcessEnv = {},
): string | undefined {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  return check(files, env);
}

describe("the check of a task's dotenv files", () => {
  it("passes a task without dotenv files, and one where Nx loads none", () => {
    expect(check({})).toBeUndefined();
    expect(
      dotenvProblem(readTaskDotenv(task, graph, root), {
        NX_LOAD_DOT_ENV_FILES: undefined,
        FORCE_COLOR: "1",
      }),
    ).toBeUndefined();
    write({ "crates/indep/.env.test": "REVIEW_COLOR=${FORCE_COLOR-unset}\n" });
    expect(dotenvProblem(readTaskDotenv(task, graph, root), {})).toBeUndefined();
  });

  // @mara verifies REQ-BATCHING
  it.each(Object.keys(runDependentVariables))(
    "fails a file that reads %s, in every form of reference",
    (name) => {
      for (const form of [
        `$${name}`,
        `\${${name}}`,
        `x\${${name}:-d}`,
        `\${${name}-d}`,
        `\${${name}:+a}`,
        `\${${name}+a}`,
        `\${NX_RUST_TEST_UNSET:-$${name}}`,
      ]) {
        expect({ form, problem: freshCheck({ ".env": `VALUE=${form}\n` }) }).toEqual({
          form,
          problem: expect.stringContaining(`.env makes Nx look up ${name} where it expands VALUE`),
        });
      }
    },
  );

  // @mara verifies REQ-BATCHING
  it("follows referenced values, $$NAME indirection, and refuses dynamic or ambiguous $ forms", () => {
    // A value of the command's environment that holds a reference.
    expect(
      freshCheck({ ".env.test": "VALUE=${INDIRECT}\n" }, { INDIRECT: "${NX_WORKSPACE_ROOT}" }),
    ).toContain("makes Nx look up NX_WORKSPACE_ROOT where it expands VALUE");
    // A variable of another file, as dotenv puts its raw value in place.
    expect(
      freshCheck({ ".env": "VALUE=${INDIRECT}\n", "crates/indep/.env": "INDIRECT=$NX_TUI\n" }),
    ).toContain("look up NX_TUI");
    // $$NAME leaves the first $ in place and re-scans `$<value of NAME>`.
    expect(
      freshCheck({
        "crates/indep/.env.test":
          "SELECTED=FORCE_COLOR\nFORCE_COLOR=file-value\nVALUE=$$SELECTED\n",
      }),
    ).toContain("crates/indep/.env.test makes Nx look up FORCE_COLOR where it expands VALUE");
    expect(
      freshCheck(
        { "crates/indep/.env.test": "VALUE=$$SELECTED\n" },
        { SELECTED: "NX_FORKED_TASK_EXECUTOR" },
      ),
    ).toContain(
      "crates/indep/.env.test makes Nx look up NX_FORKED_TASK_EXECUTOR where it expands VALUE",
    );
    expect(
      freshCheck({
        "crates/indep/.env.test":
          'export SELECTED=FORCE_COLOR # inline\r\nFORCE_COLOR=x\r\nexport VALUE="first\r\n$$SELECTED"\r\n',
      }),
    ).toContain("crates/indep/.env.test makes Nx look up FORCE_COLOR where it expands VALUE");
    expect(freshCheck({ ".env": "SELECTED={FORCE_COLOR}\nVALUE=$$SELECTED\n" })).toContain(
      "a $$ reference that can assemble a variable name dynamically",
    );
    expect(freshCheck({ ".env": "A=B\nB=FORCE_COLOR\nVALUE=$$$A\n" })).toContain(
      "a $$ reference that can assemble a variable name dynamically",
    );
    // A name assembled from a value and the file's text is refused statically.
    expect(freshCheck({ ".env": "VALUE=${FORCE_${PART}}\n" }, { PART: "COLOR" })).toContain(
      ".env expands VALUE through a ${...} reference whose variable name is assembled dynamically",
    );
    expect(freshCheck({ ".env": "VALUE=$${NAME}\n" }, { NAME: "NX_TASK_HASH" })).toContain(
      ".env expands VALUE through a $$ reference that can assemble a variable name dynamically",
    );
    expect(
      freshCheck({ ".env": "VALUE=${DOLLAR}NX_VERBOSE_LOGGING\n" }, { DOLLAR: "$" }),
    ).toContain(".env expands VALUE (via DOLLAR) through a trailing $ that can join adjacent text");
    // Both branches of :-, -, :+ and + are walked statically, also where the
    // condition variable is set or unset.
    expect(
      freshCheck({ ".env": "SET=x\nVALUE=${SET:-$NX_FORKED_TASK_EXECUTOR}\n" }, { SET: "x" }),
    ).toContain("look up NX_FORKED_TASK_EXECUTOR where it expands VALUE");
    expect(
      freshCheck({ ".env": "SET=x\nVALUE=${UNSET_TOO:+$NX_TUI}${SET:+ok}\n" }, { SET: "x" }),
    ).toContain("look up NX_TUI where it expands VALUE");
    expect(freshCheck({ ".env": "VALUE=${SET:-$FORCE_COLOR}\n" }, { SET: "x" })).toContain(
      "look up FORCE_COLOR where it expands VALUE",
    );
  });

  it("never prints any character from a file or environment value in any diagnostic", () => {
    const secret = "NX_RUST_SECRET_MARKER_9F3A";
    const cases: [Record<string, string>, NodeJS.ProcessEnv][] = [
      [{ ".env": `VALUE=\${${secret}_\${PART}}\n` }, { PART: secret }],
      [{ ".env": `VALUE=\${A}\n` }, { A: `\${${secret}` }],
      [{ ".env": `VALUE=$\${${secret}}\n` }, {}],
      [{ ".env": "VALUE=${DUMMY_TOKEN}\n" }, { DUMMY_TOKEN: `$&${secret}` }],
      [{ ".env": `VALUE=\${A:-$&${secret}}\n` }, {}],
      [{ ".env": "VALUE=${DUMMY_TOKEN}COLOR\n" }, { DUMMY_TOKEN: `${secret}$` }],
      [{ ".env": "VALUE=${DUMMY_TOKEN}COLOR\n" }, { DUMMY_TOKEN: `$${secret}` }],
      [{ ".env": "SELECTED=$$${secret}\nVALUE=$$SELECTED\n" }, { SELECTED: `{${secret}}` }],
      // Nested reference inside a command value reached via a non-identifier key
      // (`${1}`) must never promote a key parsed from that value into `via`.
      [{ ".env": "VALUE=${1}\n" }, { "1": `\${${secret}:-$&}` }],
      [{ ".env": "VALUE=${1}\n" }, { "1": `\${${secret}}`, [secret]: "$&" }],
      [{ ".env": `VALUE=\${FORCE_COLOR:-${secret}}\n` }, { FORCE_COLOR: secret }],
      [{ ".env": `NX_LOAD_DOT_ENV_FILES=${secret}\n` }, {}],
      [
        { ".env": "A=1\n", ".env.vault": `DOTENV_VAULT_TEST=${secret}\n` },
        { DOTENV_KEY: `dotenv://:${secret}@x/.env.vault?environment=test` },
      ],
    ];
    for (const [files, env] of cases) {
      const problem = freshCheck(files, env);
      expect(problem).toBeDefined();
      expect(problem).not.toContain(secret);
      expect(problem).not.toContain("SECRET_MARKER");
      expect(problem).not.toContain("9F3A");
    }
  });

  it("passes self-append idioms whether the variable is unset or set in the command", () => {
    const cases: [string, string, string][] = [
      ["RUSTFLAGS=${RUSTFLAGS} --cfg tokio_unstable", "RUSTFLAGS", "-Dwarnings"],
      ['RUSTFLAGS="$RUSTFLAGS -C target-cpu=native"', "RUSTFLAGS", "-Dwarnings"],
      ["PATH=${PATH}:./bin", "PATH", "/usr/bin:/bin"],
      [
        "CARGO_BUILD_RUSTFLAGS=${CARGO_BUILD_RUSTFLAGS:-} -C debuginfo=0",
        "CARGO_BUILD_RUSTFLAGS",
        "-Dwarnings",
      ],
      ['RUSTFLAGS="-C target-cpu=native $RUSTFLAGS"', "RUSTFLAGS", "-Dwarnings"],
    ];
    for (const [line, name, preset] of cases) {
      expect(freshCheck({ "crates/indep/.env.test": `${line}\n` })).toBeUndefined();
      expect(
        freshCheck({ "crates/indep/.env.test": `${line}\n` }, { [name]: preset }),
      ).toBeUndefined();
    }
  });

  it("checks defaults and command values even on a direct self-reference", () => {
    expect(check({ ".env": "RUSTFLAGS=${RUSTFLAGS:-$FORCE_COLOR}\n" })).toContain(
      "look up FORCE_COLOR",
    );
    expect(
      freshCheck({ ".env": "RUSTFLAGS=${RUSTFLAGS} -L $LIB_DIR\n" }, { RUSTFLAGS: "$NX_TUI" }),
    ).toContain("look up NX_TUI");
  });

  it("checks a long command cycle with repeated references without expanding it", () => {
    const env: NodeJS.ProcessEnv = {};
    const length = 5000;
    for (let index = 0; index < length; index++) {
      const next = `\${V${(index + 1) % length}}`;
      env[`V${index}`] = `${next} ${next}`;
    }
    expect(check({ ".env": "VALUE=${VALUE} $V0\n" }, env)).toBeUndefined();
  });

  it("passes files that only define such a variable, escape it, or read other variables", () => {
    expect(
      check(
        {
          ".env": "FORCE_COLOR=1\nNX_TASK_HASH=${FORCE_COLOR}\nPASSWORD=pa$$word\nREGEX=^foo$\n",
          "crates/indep/.env.test": "ESCAPED=\\$FORCE_COLOR\nHOMELY=${HOME}/x\nUSE=${PASSWORD}\n",
        },
        { HOME: "/home/someone" },
      ),
    ).toBeUndefined();
  });

  it("finds no variable of the set where the real dotenv-expand gives the same values whatever they are", () => {
    // Nx's own loader, over environments that differ only in the variables
    // of the set: where the check finds none of them looked up, the values
    // of every other variable agree.
    const { loadAndExpandDotEnvFile } = require("nx/src/tasks-runner/task-env");
    const cases: [string, NodeJS.ProcessEnv][] = [
      ["A=${B}\nB=$HOME\nC=${A:-x}${D:+y}\n", { HOME: "/h", D: "" }],
      ["A=pa$$word\nB=${A}\nC=\\${FORCE_COLOR}\n", {}],
      ["FORCE_COLOR=1\nA=${UNSET:-plain}\n", {}],
      ["RUSTFLAGS=${RUSTFLAGS} --cfg tokio_unstable\n", {}],
      ["APP.VERSION=1\nA=${APP.VERSION}\nB=${SET:?error}\n", { SET: "$FORCE_COLOR" }],
      ["A=\\\\$FORCE_COLOR\nB=${UNCLOSED\nC=${}\n", {}],
    ];
    const names = Object.keys(runDependentVariables);
    for (const [content, env] of cases) {
      expect(freshCheck({ ".env": content }, env)).toBeUndefined();
      const results = [{}, Object.fromEntries(names.map((name) => [name, "$HOME-{}"]))].map(
        (unsafe) => {
          const into: NodeJS.ProcessEnv = { ...env, ...unsafe };
          loadAndExpandDotEnvFile([join(root, ".env")], into);
          return Object.fromEntries(Object.entries(into).filter(([name]) => !names.includes(name)));
        },
      );
      expect(results[1]).toEqual(results[0]);
    }
  });

  // @mara verifies REQ-BATCHING
  it("decides whether Nx loaded the files from the value that decided it, and fails a task whose files define it", () => {
    // The reviewer's files: the task ends with false, although Nx loaded them.
    expect(
      check(
        {
          ".env": "NX_LOAD_DOT_ENV_FILES=true\n",
          "crates/indep/.env.test":
            "NX_LOAD_DOT_ENV_FILES=false\nREVIEW_COLOR=${FORCE_COLOR-unset}\n",
        },
        { NX_LOAD_DOT_ENV_FILES: "false", REVIEW_COLOR: "unset" },
      ),
    ).toBe(
      "crates/indep/.env.test and .env define NX_LOAD_DOT_ENV_FILES, which decides in the nx process whether Nx loads the task's dotenv files at all, while the task's own environment can end with the file's value; @convesoft/nx-rust then cannot tell whether Nx loaded them, nor check them. The task does not run, so that Nx stores no result for it. Remove the definition of NX_LOAD_DOT_ENV_FILES from crates/indep/.env.test and .env; to switch the loading of dotenv files off, set NX_LOAD_DOT_ENV_FILES=false in the environment of the nx command, in the shell or the CI settings.",
    );
    // Whatever value the file gives, and where Nx does not load the files.
    expect(
      freshCheck(
        { ".env.local": "NX_LOAD_DOT_ENV_FILES=true\n" },
        { NX_LOAD_DOT_ENV_FILES: "false" },
      ),
    ).toContain(".env.local defines NX_LOAD_DOT_ENV_FILES");
    // Defined nowhere, the task's value is the nx process's.
    expect(
      freshCheck(
        { "crates/indep/.env.test": "REVIEW_COLOR=${FORCE_COLOR-unset}\n" },
        { NX_LOAD_DOT_ENV_FILES: "false" },
      ),
    ).toBeUndefined();
  });
});

// A tripwire on the matching, splitting, escaping and replacing behaviour of
// `dotenv-expand` (`lib/main.js`) that `dotenv-check.ts` follows (RISK-UPSTREAM-CHANGES).
// Users are not blocked at run time
// when Nx ships a newer `dotenv-expand`; this test trips in this repository
// before that Nx version counts as supported (REQ-COMPATIBILITY).

describe("the environment that the plugin gives cargo", () => {
  it("removes the root files' values again where Nx loads no dotenv files, apart from what Nx sets after them", () => {
    write({ ".env": "ROOT=1\nNX_SKIP_NX_CACHE=true\n", ".env.local": "OTHER=2\n" });
    const env = { ROOT: "1", OTHER: "changed", NX_SKIP_NX_CACHE: "true", KEPT: "kept" };
    const dotenv = readTaskDotenv(task, graph, root);
    expect(taskDotenvLayer(dotenv, { ...env, NX_LOAD_DOT_ENV_FILES: "false" }, "single")).toEqual({
      env: {
        OTHER: "changed",
        NX_SKIP_NX_CACHE: "true",
        KEPT: "kept",
        NX_LOAD_DOT_ENV_FILES: "false",
      },
    });
    expect(taskDotenvLayer(dotenv, { ...env, NX_LOAD_DOT_ENV_FILES: "true" }, "single")).toEqual({
      env: {
        ...env,
        NX_LOAD_DOT_ENV_FILES: "true",
      },
    });
  });
});
