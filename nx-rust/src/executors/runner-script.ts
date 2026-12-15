import { join } from "node:path";

export function runnerScript(): string {
  return join(__dirname, "test-runner.js");
}

export function runnerCommand(): string[] {
  return [process.execPath, runnerScript()];
}
