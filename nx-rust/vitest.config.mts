import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { HeaviestFirst } from "./vitest.sequencer.mts";
import { SkippedTestsReporter } from "./vitest.skipped-tests-reporter.mts";
import { TimingsReporter } from "./vitest.timings-reporter.mts";

/**
 * The most test files that run at once. Each one has a process of its own, and
 * the Nx and cargo processes that its tests start hold more memory besides, so
 * that Vitest's default of one per core but one exhausts the memory of a
 * machine with many cores. Where there are fewer cores, that default applies.
 */
const maxWorkers = 3;

export default defineConfig({
  test: {
    // The files that Jest ran. Vitest's default leaves out some, such as `test.ts`.
    include: ["**/?(*.)+(spec|test).?([cm])[jt]s?(x)"],
    globals: true,
    environment: "node",
    // A process per file: the tests change `process.env` and spy on modules.
    pool: "forks",
    isolate: true,
    maxWorkers: Math.max(1, Math.min(maxWorkers, availableParallelism() - 1)),
    globalSetup: "./test/harness/global-setup.ts",
    // Vitest fails a test or hook that overran its limit also when it was
    // synchronous. Most are, and a busy machine makes them many times slower
    // than the default of 5 seconds allows for.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    sequence: { sequencer: HeaviestFirst },
    // Whole values in the titles of `it.each`, or several cases share a name.
    taskTitleValueFormatTruncate: 0,
    // `mara results read --reporter vitest` needs the line of each test.
    includeTaskLocation: true,
    reporters: [
      "default",
      ["json", { outputFile: "../dist/vitest/nx-rust.json" }],
      ...(process.env.NX_RUST_TEST_TIMINGS_OUTPUT ? [new TimingsReporter()] : []),
      ...(process.env.NX_RUST_FAIL_ON_SKIPPED_TESTS === "true" ? [new SkippedTestsReporter()] : []),
    ],
  },
});
