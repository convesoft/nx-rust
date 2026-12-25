import type { Reporter, TestModule, Vitest } from "vitest/node";

/** The error for a run that skipped `tests`, or `undefined` if it skipped none. */
function skippedTestsError(tests: { file: string; name: string }[]): string | undefined {
  if (tests.length === 0) {
    return undefined;
  }
  const names = tests.map(({ file, name }) => `  ${file}: ${name}`);
  return `NX_RUST_FAIL_ON_SKIPPED_TESTS is set, and ${tests.length} test(s) were skipped:\n${names.join("\n")}`;
}

/**
 * Vitest reporter that fails the run and names each skipped test. CI turns it
 * on with `NX_RUST_FAIL_ON_SKIPPED_TESTS`, because it installs every tool
 * whose absence skips tests. Vitest reports the tests that `-t` leaves out as
 * skipped too, so a run with a name filter is not checked. Tests without a
 * function, which Vitest takes for `todo`, count as skipped.
 */
export class SkippedTestsReporter implements Reporter {
  private filtered = false;

  onInit(vitest: Vitest): void {
    this.filtered = Boolean(vitest.config.testNamePattern);
  }

  onTestRunEnd(modules: readonly TestModule[]): void {
    if (this.filtered) {
      return;
    }
    const skipped = modules.flatMap((module) =>
      [...module.children.allTests("skipped")].map((test) => ({
        file: module.relativeModuleId,
        name: test.fullName,
      })),
    );
    const error = skippedTestsError(skipped);
    if (error !== undefined) {
      console.error(error);
      process.exitCode = 1;
    }
  }
}
