import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The files that Jest ran. Vitest's default leaves out some, such as `test.ts`.
    include: ["**/?(*.)+(spec|test).?([cm])[jt]s?(x)"],
    globals: true,
    environment: "node",
    pool: "forks",
    // Every file would use the one registry and `tmp/test-project`.
    fileParallelism: false,
    globalSetup: "../tools/scripts/start-local-registry.ts",
    // Vitest fails a test or hook that overran its limit also when it was
    // synchronous. Most are, and a busy machine makes them many times slower
    // than the default of 5 seconds allows for.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // The registry can take 30 seconds to stop.
    teardownTimeout: 60_000,
    // Whole values in the titles of `it.each`, or several cases share a name.
    taskTitleValueFormatTruncate: 0,
    // `mara results read --reporter vitest` needs the line of each test.
    includeTaskLocation: true,
    reporters: ["default", ["json", { outputFile: "../dist/vitest/nx-rust-e2e.json" }]],
  },
});
