import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Matches cargo-affected 0.4.1's `Db::open` schema (src/db.rs) using Node's SQLite.
const cargoAffectedSchema = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS test_regions (
    binary_id TEXT NOT NULL,
    test_name TEXT NOT NULL,
    source_file TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    env_fingerprint TEXT NOT NULL,
    collect_sha TEXT NOT NULL,
    PRIMARY KEY (binary_id, test_name, source_file, line_start, line_end, env_fingerprint, collect_sha)
);
CREATE INDEX IF NOT EXISTS idx_test_regions_lookup
    ON test_regions(source_file, env_fingerprint, collect_sha, line_start, line_end);
CREATE TABLE IF NOT EXISTS fingerprints (fingerprint TEXT PRIMARY KEY, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fingerprint_components (
    env_fingerprint TEXT NOT NULL,
    label TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (env_fingerprint, label)
);
`;

export function openBaseline(workspaceRoot: string): DatabaseSync {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const file = join(workspaceRoot, "target", "affected", "coverage.db");
  mkdirSync(dirname(file), { recursive: true });
  const connection = new DatabaseSync(file);
  connection.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  connection.exec(cargoAffectedSchema);
  return connection;
}

export function addCoverage(
  connection: DatabaseSync,
  commits: readonly string[],
  fingerprint = "fp1",
) {
  const insert = connection.prepare(
    "INSERT OR IGNORE INTO test_regions VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  commits.forEach((commit, index) =>
    insert.run("a", `t${index}`, "src/lib.rs", 1, 3, fingerprint, commit),
  );
}

/** Adds the crate root row that cargo-affected stores for a test that started a binary. */
export function addStartedBinary(
  workspaceRoot: string,
  commit: string,
  test: { binary: string; name: string },
  crateRoot: string,
): void {
  const connection = openBaseline(workspaceRoot);
  connection
    .prepare("INSERT INTO test_regions VALUES (?, ?, ?, 1, 9223372036854775807, 'fp1', ?)")
    .run(test.binary, test.name, crateRoot, commit);
  connection.close();
}

export function writeBaseline(workspaceRoot: string, commits: readonly string[]): void {
  const connection = openBaseline(workspaceRoot);
  addCoverage(connection, commits);
  connection.close();
}
