const { availableParallelism } = require("node:os");

/**
 * The most test files that run at once. A Jest worker holds about 130 to
 * 190 MB when the run starts and up to about 350 MB later, and the Nx and
 * cargo processes that its tests start hold more besides, so that Jest's
 * default of one worker per core but one exhausts the memory of a machine
 * with many cores. Where there are fewer cores, Jest's default applies.
 */
const maxWorkers = 3;

const extraReporters = [
  ...(process.env.NX_RUST_JEST_TIMINGS_OUTPUT ? ["<rootDir>/jest.timings-reporter.cjs"] : []),
  ...(process.env.NX_RUST_FAIL_ON_SKIPPED_TESTS === "true"
    ? ["<rootDir>/jest.skipped-tests-reporter.cjs"]
    : []),
];

module.exports = {
  displayName: "@convesoft/nx-rust",
  preset: "../jest.preset.js",
  testEnvironment: "node",
  maxWorkers: Math.max(1, Math.min(maxWorkers, availableParallelism() - 1)),
  globalSetup: "<rootDir>/test/harness/global-setup.ts",
  globalTeardown: "<rootDir>/test/harness/global-teardown.ts",
  testSequencer: "<rootDir>/jest.sequencer.cjs",
  ...(extraReporters.length > 0 ? { reporters: ["default", ...extraReporters] } : {}),
  transform: {
    "^.+\\.[tj]s$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.spec.json" }],
  },
  moduleFileExtensions: ["ts", "js", "html"],
  coverageDirectory: "../coverage/nx-rust",
  passWithNoTests: true,
};
