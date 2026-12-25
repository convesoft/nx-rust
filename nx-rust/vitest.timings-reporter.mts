import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import type { Reporter, TestModule } from "vitest/node";

/**
 * Minimal Vitest reporter that writes per-suite wall-time durations in
 * milliseconds to the path in `NX_RUST_TEST_TIMINGS_OUTPUT` without altering
 * Vitest's default console output. Keys are POSIX paths relative to Vitest's
 * `root` (matching `nx-rust/vitest.sequencer.mts`).
 */
export class TimingsReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]): void {
    const outputPath = process.env.NX_RUST_TEST_TIMINGS_OUTPUT;
    if (!outputPath) {
      return;
    }
    const entries: [string, number][] = [];
    for (const module of modules) {
      const times = module.diagnostic();
      // A file occupies its worker while it starts and loads, too.
      const raw =
        times.environmentSetupDuration +
        times.prepareDuration +
        times.setupDuration +
        times.collectDuration +
        times.duration;
      if (Number.isFinite(raw)) {
        const rel = module.relativeModuleId.split("\\").join(posix.sep);
        entries.push([rel, Math.max(0, Math.round(raw))]);
      }
    }
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, JSON.stringify(Object.fromEntries(entries)));
  }
}
