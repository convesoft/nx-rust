/**
 * Fails unless every accepted contract with an `@mara verifies` marker has all
 * its linked tests run and passed, as Mara's gate `tests-passed` judges them.
 *
 *     node tools/scripts/contract-tests.mts [<rows.json>...]
 *
 * CI names the files that `mara results read` wrote in the job of each test
 * run, for the commit which that job checked out. Mara counts rows of another
 * commit as `stale`. Without arguments, the script reads the reports that the
 * two suites left in `dist/vitest`, as results of the current commit.
 *
 * It runs at the root of the repository.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

type Value = string | number;

interface GatePage {
  items: {
    item: { id: string };
    outcome: string;
    rows: { relation: string; values: Value[] }[];
  }[];
  next_cursor?: string | null;
}

const localReports = ["dist/vitest/nx-rust.json", "dist/vitest/nx-rust-e2e.json"];

/** What the states of a linked test mean (Mara's `results.dl`). */
const reasons: Record<string, string> = {
  fail: "failed",
  error: "did not finish, or its file failed",
  flaky: "passed only after a retry",
  skipped: "was skipped",
  not_run: "was not run",
  stale: "has results of another commit only",
  ambiguous: "shares its line with another test, so its result proves neither",
  not_a_test: "is not a test: put the marker directly above a call of `it` or `test`",
};

/** Runs Mara. A gate that does not pass exits with 1 and still prints its result. */
function mara<T>(...args: string[]): T {
  const { stdout, stderr, error } = spawnSync(
    join("node_modules", ".bin", "mara"),
    ["--no-daemon", "--format", "json", ...args],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (error) throw error;
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`mara ${args.slice(0, 3).join(" ")} printed no result: ${stderr || stdout}`);
  }
  if (result.error) throw new Error(result.error.message);
  return result;
}

/** The rows of one test run. A run without any result is an error. */
function readRows(file: string): Value[][] {
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read the test results ${file}: ${(error as Error).message}`);
  }
  if (!Array.isArray(rows) || rows.length === 0)
    throw new Error(`The test results ${file} hold no test`);
  return rows;
}

/** The accepted contracts that a `verifies` marker names. */
function linkedContracts(scratch: string): string[] {
  const file = join(scratch, "contracts.json");
  mara("query", "view", "enforcement-map", "--output", file);
  const rows: Value[][] = JSON.parse(readFileSync(file, "utf8"));
  return rows
    .filter(([, , , status, , , , verifies]) => status === "accepted" && Number(verifies) > 0)
    .map(([, id]) => String(id))
    .sort();
}

function describeRow(relation: string, values: Value[]): string {
  const [, path, line, test, name, state] = values;
  switch (relation) {
    case "linked_test_not_passed": {
      const result = `${path}:${line} "${test}" ${reasons[state] ?? state}`;
      return name ? `${result}\n      case: ${name}` : result;
    }
    case "unplaced_failure":
      return `${path}:${line} "${test}" has the name of a failed case that fits no test in source`;
    default:
      return `${relation}: ${values.slice(1).join(" ")}`;
  }
}

function main(scratch: string, files: string[]): void {
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (files.length === 0) {
    files = localReports.map((report) => {
      const rows = join(scratch, basename(report));
      const from = ["--reporter", "vitest", "--candidate", candidate];
      mara("results", "read", report, ...from, "--output", rows);
      return rows;
    });
  }
  const cases = join(scratch, "cases.json");
  writeFileSync(cases, JSON.stringify(files.flatMap(readRows)));

  const contracts = linkedContracts(scratch);
  if (contracts.length === 0) throw new Error("Mara lists no accepted contract with a linked test");

  const inputs = [`candidate=${candidate}`, `test_case=@${cases}`];
  const request = ["query", "gate", "tests-passed", "--limit", "100", "--complete", "test_case"]
    .concat(inputs.flatMap((input) => ["--input", input]))
    .concat(contracts.flatMap((id) => ["--id", id]));
  const passed = new Set<string>();
  const failures: string[] = [];
  let cursor: string | null | undefined;
  do {
    const page = mara<GatePage>(...request, ...(cursor ? ["--cursor", cursor] : []));
    for (const { item, outcome, rows } of page.items) {
      if (outcome === "passed") passed.add(item.id);
      const details = rows.map(({ relation, values }) => `    ${describeRow(relation, values)}`);
      if (outcome !== "passed") failures.push([`  ${item.id} (${outcome})`, ...details].join("\n"));
    }
    cursor = page.next_cursor;
  } while (cursor);

  console.log(
    `${passed.size} of ${contracts.length} contracts with linked tests passed on ${candidate}`,
  );
  if (contracts.some((id) => !passed.has(id)))
    throw new Error(`These contracts are not proven by their tests:\n${failures.join("\n")}`);
}

const scratch = mkdtempSync(join(tmpdir(), "contract-tests-"));
try {
  main(scratch, process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
