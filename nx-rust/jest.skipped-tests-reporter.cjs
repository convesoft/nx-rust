const { relative } = require("node:path");

/** The error for a run that skipped `tests`, or `undefined` if it skipped none. */
function skippedTestsError(tests) {
  if (tests.length === 0) {
    return undefined;
  }
  const names = tests.map(({ file, name }) => `  ${file}: ${name}`);
  return new Error(
    `NX_RUST_FAIL_ON_SKIPPED_TESTS is set, and ${tests.length} test(s) were skipped:\n${names.join("\n")}`,
  );
}

/**
 * Jest reporter that fails the run and names each skipped test. CI turns it
 * on with `NX_RUST_FAIL_ON_SKIPPED_TESTS`, because it installs every tool
 * whose absence skips tests. Jest reports the tests that `-t` leaves out as
 * skipped too, so a run with a name filter is not checked.
 */
class SkippedTestsReporter {
  constructor(globalConfig) {
    this.rootDir = globalConfig.rootDir;
    this.filtered = Boolean(globalConfig.testNamePattern);
  }

  onRunComplete(_contexts, results) {
    if (this.filtered) {
      return;
    }
    const skipped = results.testResults.flatMap((suite) =>
      suite.testResults
        .filter(({ status }) => status === "pending")
        .map(({ fullName }) => ({
          file: relative(this.rootDir, suite.testFilePath),
          name: fullName,
        })),
    );
    this.error = skippedTestsError(skipped);
    if (this.error) {
      console.error(this.error.message);
    }
  }

  /** Jest exits with a failure when a reporter returns an error here. */
  getLastError() {
    return this.error;
  }
}

module.exports = SkippedTestsReporter;
