import { printedTestMode } from "./test-mode";

// Runtime input probe: prints the workspace test mode for Nx task hashing.
// @mara implements REQ-TEST-MODE-KEY
function printTestMode(): void {
  process.stdout.write(`${printedTestMode(process.env, process.cwd(), process.argv[2] ?? ".")}\n`);
}

printTestMode();
