import { compilePlugin } from "./compiled-plugin";
import { endTestRun, startTestRun } from "./test-run";

/** Vitest's global setup for the unit tests. */
export function setup(): void {
  startTestRun();
  compilePlugin();
}

/** Vitest's global teardown for the unit tests. */
export function teardown(): void {
  endTestRun();
}
