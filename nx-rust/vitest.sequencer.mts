import { readFileSync, statSync } from "node:fs";
import { basename, posix, relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Fallback ordering for cold runs that have no recorded CI timing profile yet
 * (for example a fresh local checkout before Vitest writes its results cache, or
 * the very first CI run before `unit-test-timings.json` is cached). When a timing
 * profile is provided through `NX_RUST_TEST_TIMINGS_FILE`, its measured
 * durations govern both sharding and sorting instead.
 */
export const heaviest = [
  "napi-build.spec.ts",
  "affected-coverage-scope.spec.ts",
  "affected-coverage.spec.ts",
  "affected-coverage-baseline.spec.ts",
  "cache-keys.spec.ts",
  "executors.spec.ts",
  "batch-runs.spec.ts",
  "lockfile-runs.spec.ts",
  "installation.spec.ts",
  "caching-runs.spec.ts",
  "lockfile-keys.spec.ts",
  "batch-builds.spec.ts",
  "clippy-conf-dir.spec.ts",
  "shared-executables.spec.ts",
  "workspace-inputs.spec.ts",
  "workspace-build.spec.ts",
  "build-input-check.spec.ts",
  "warnings.spec.ts",
  "test-after-build.spec.ts",
  "wasm-build.spec.ts",
];

function normalizedRelativePath(root: string, test: TestSpecification): string {
  return relative(root, test.moduleId).split("\\").join(posix.sep);
}

function byPath(a: { relPath: string }, b: { relPath: string }): number {
  return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
}

function fileSize(test: TestSpecification): number {
  try {
    return statSync(test.moduleId).size;
  } catch {
    return 0;
  }
}

/**
 * Loads a `{ "<relative posix path>": durationMs }` timing profile from
 * `NX_RUST_TEST_TIMINGS_FILE` when set and valid; returns an empty map
 * otherwise so a missing or corrupt cache never breaks a run.
 */
function loadTimings(): Map<string, number> {
  const filePath = process.env.NX_RUST_TEST_TIMINGS_FILE;
  if (!filePath) {
    return new Map();
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Map();
    }
    const timings = new Map<string, number>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        timings.set(key.split("\\").join(posix.sep), value);
      }
    }
    return timings;
  } catch {
    return new Map();
  }
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 1000;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Shards suites using deterministic Longest Processing Time first (LPT)
 * bin-packing from `NX_RUST_TEST_TIMINGS_FILE` when available (falling back to
 * {@link heaviest} and file size on a cold cache), and sorts each run longest
 * first so workers finish together.
 */
export class HeaviestFirst extends BaseSequencer {
  override async shard(tests: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (shard === undefined) {
      return tests;
    }
    const timings = loadTimings();
    const hasTimings = timings.size > 0;
    const defaultDuration = hasTimings ? median([...timings.values()]) : 0;

    // On a cold cache without measured durations, assign synthetic weights
    // above file sizes so `heaviest` specs still spread across distinct shards.
    const maxFileSize = hasTimings ? 0 : Math.max(1, ...tests.map((test) => fileSize(test)));

    const weighted = tests.map((test) => {
      const relPath = normalizedRelativePath(root, test);
      let weight: number;
      if (hasTimings) {
        weight = timings.get(relPath) ?? defaultDuration;
      } else {
        const rank = heaviest.indexOf(basename(test.moduleId));
        weight = rank >= 0 ? maxFileSize * (heaviest.length - rank + 1) : fileSize(test);
      }
      return { test, relPath, weight };
    });

    weighted.sort((a, b) => b.weight - a.weight || byPath(a, b));

    const loads = Array<number>(shard.count).fill(0);
    const counts = Array<number>(shard.count).fill(0);
    const buckets = Array.from({ length: shard.count }, (): TestSpecification[] => []);

    for (const entry of weighted) {
      let target = 0;
      for (let i = 1; i < shard.count; i++) {
        if (
          loads[i] < loads[target] ||
          (loads[i] === loads[target] && counts[i] < counts[target])
        ) {
          target = i;
        }
      }
      buckets[target].push(entry.test);
      loads[target] += entry.weight;
      counts[target] += 1;
    }

    return buckets[shard.index - 1] ?? [];
  }

  override async sort(tests: TestSpecification[]): Promise<TestSpecification[]> {
    const timings = loadTimings();
    if (timings.size > 0) {
      const known: { test: TestSpecification; relPath: string; ms: number }[] = [];
      const unknown: TestSpecification[] = [];
      for (const test of tests) {
        const relPath = normalizedRelativePath(this.ctx.config.root, test);
        const ms = timings.get(relPath);
        if (ms === undefined) {
          unknown.push(test);
        } else {
          known.push({ test, relPath, ms });
        }
      }
      known.sort((a, b) => b.ms - a.ms || byPath(a, b));
      const rest = await super.sort(unknown);
      return [...known.map((entry) => entry.test), ...rest];
    }

    const rank = (test: TestSpecification) => heaviest.indexOf(basename(test.moduleId));
    const first = tests.filter((test) => rank(test) >= 0).sort((a, b) => rank(a) - rank(b));
    const rest = await super.sort(tests.filter((test) => rank(test) < 0));
    return [...first, ...rest];
  }
}
