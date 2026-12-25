import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TestSpecification, Vitest } from "vitest/node";
import { HeaviestFirst } from "../vitest.sequencer.mts";

const packageRoot = join(__dirname, "..");

/** What the sequencer reads of a test file. */
function fakeTest(filePath: string): TestSpecification {
  return { moduleId: filePath } as TestSpecification;
}

/** The files that the shard `index` of `count` runs. */
function shard(tests: TestSpecification[], index: number, count: number) {
  const context = { config: { root: packageRoot, shard: { index, count } } } as Vitest;
  return new HeaviestFirst(context).shard(tests);
}

function allSpecTests(): TestSpecification[] {
  return readdirSync(__dirname)
    .filter((name) => name.endsWith(".spec.ts"))
    .sort()
    .map((name) => fakeTest(join(__dirname, name)));
}

describe("HeaviestFirst Vitest sequencer", () => {
  let tempDir: string;
  const savedTimingsFile = process.env.NX_RUST_TEST_TIMINGS_FILE;
  const savedTimingsOutput = process.env.NX_RUST_TEST_TIMINGS_OUTPUT;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "nx-rust-sequencer-"));
    delete process.env.NX_RUST_TEST_TIMINGS_FILE;
    delete process.env.NX_RUST_TEST_TIMINGS_OUTPUT;
  });

  afterEach(() => {
    if (savedTimingsFile === undefined) {
      delete process.env.NX_RUST_TEST_TIMINGS_FILE;
    } else {
      process.env.NX_RUST_TEST_TIMINGS_FILE = savedTimingsFile;
    }
    if (savedTimingsOutput === undefined) {
      delete process.env.NX_RUST_TEST_TIMINGS_OUTPUT;
    } else {
      process.env.NX_RUST_TEST_TIMINGS_OUTPUT = savedTimingsOutput;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([4])(
    "partitions every spec file across %i shards with no duplicates or omissions on a cold cache",
    async (shardCount) => {
      const tests = allSpecTests();
      const shards = await Promise.all(
        Array.from({ length: shardCount }, (_, index) => shard(tests, index + 1, shardCount)),
      );
      const combined = shards.flatMap((shard) => shard.map((test) => test.moduleId));

      expect(combined.length).toBe(tests.length);
      expect([...new Set(combined)].sort()).toEqual(tests.map((test) => test.moduleId).sort());
    },
  );

  it("bin-packs skewed CI durations with LPT and partitions all suites regardless of input order", async () => {
    const durations: Record<string, number> = {
      "test/a.spec.ts": 100_000,
      "test/b.spec.ts": 80_000,
      "test/c.spec.ts": 70_000,
      "test/d.spec.ts": 60_000,
      "test/e.spec.ts": 40_000,
      "test/f.spec.ts": 30_000,
      "test/g.spec.ts": 20_000,
      "test/h.spec.ts": 10_000,
    };
    const timingsFile = join(tempDir, "timings.json");
    writeFileSync(timingsFile, JSON.stringify(durations));
    process.env.NX_RUST_TEST_TIMINGS_FILE = timingsFile;

    const tests = Object.keys(durations).map((rel) => fakeTest(join(packageRoot, rel)));
    const reversed = [...tests].reverse();
    const shards = await Promise.all([1, 2, 3, 4].map((index) => shard(tests, index, 4)));

    // Order independence across shards.
    for (let i = 1; i <= 4; i++) {
      expect((await shard(reversed, i, 4)).map((test) => test.moduleId)).toEqual(
        shards[i - 1].map((test) => test.moduleId),
      );
    }

    // Complete partition.
    const combined = shards.flatMap((shard) => shard.map((test) => test.moduleId));
    expect(combined.sort()).toEqual(tests.map((test) => test.moduleId).sort());

    // LPT balances [100+10=110, 80+20=100, 70+30=100, 60+40=100].
    const totals = shards
      .map((shard) =>
        shard.reduce((sum, test) => sum + durations[`test/${basename(test.moduleId)}`], 0),
      )
      .sort((a, b) => a - b);
    expect(totals).toEqual([100_000, 100_000, 100_000, 110_000]);
  });
});
