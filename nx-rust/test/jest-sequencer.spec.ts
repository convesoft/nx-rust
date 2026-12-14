import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const HeaviestFirst = require("../jest.sequencer.cjs") as {
  new (): {
    shard(tests: FakeTest[], options: { shardIndex: number; shardCount: number }): FakeTest[];
    sort(tests: FakeTest[]): Promise<FakeTest[]>;
  };
  heaviest: string[];
};

interface FakeTest {
  path: string;
  context: {
    config: { rootDir: string; cache: boolean; cacheDirectory: string; id: string };
    hasteFS: { getSize(filePath: string): number | null };
  };
}

const packageRoot = join(__dirname, "..");

function fakeTest(filePath: string, size: number | null = null): FakeTest {
  return {
    path: filePath,
    context: {
      config: {
        rootDir: packageRoot,
        cache: false,
        cacheDirectory: "/nonexistent",
        id: "test",
      },
      hasteFS: { getSize: () => size },
    },
  };
}

function allSpecTests(): FakeTest[] {
  return readdirSync(__dirname)
    .filter((name) => name.endsWith(".spec.ts"))
    .sort()
    .map((name) => fakeTest(join(__dirname, name)));
}

describe("HeaviestFirst Jest sequencer", () => {
  const sequencer = new HeaviestFirst();
  let tempDir: string;
  const savedTimingsFile = process.env.NX_RUST_JEST_TIMINGS_FILE;
  const savedTimingsOutput = process.env.NX_RUST_JEST_TIMINGS_OUTPUT;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "nx-rust-sequencer-"));
    delete process.env.NX_RUST_JEST_TIMINGS_FILE;
    delete process.env.NX_RUST_JEST_TIMINGS_OUTPUT;
  });

  afterEach(() => {
    if (savedTimingsFile === undefined) {
      delete process.env.NX_RUST_JEST_TIMINGS_FILE;
    } else {
      process.env.NX_RUST_JEST_TIMINGS_FILE = savedTimingsFile;
    }
    if (savedTimingsOutput === undefined) {
      delete process.env.NX_RUST_JEST_TIMINGS_OUTPUT;
    } else {
      process.env.NX_RUST_JEST_TIMINGS_OUTPUT = savedTimingsOutput;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([4])(
    "partitions every spec file across %i shards with no duplicates or omissions on a cold cache",
    (shardCount) => {
      const tests = allSpecTests();
      const shards = Array.from({ length: shardCount }, (_, index) =>
        sequencer.shard(tests, { shardIndex: index + 1, shardCount }),
      );
      const combined = shards.flatMap((shard) => shard.map((test) => test.path));

      expect(combined.length).toBe(tests.length);
      expect([...new Set(combined)].sort()).toEqual(tests.map((test) => test.path).sort());
    },
  );

  it("bin-packs skewed CI durations with LPT and partitions all suites regardless of input order", () => {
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
    process.env.NX_RUST_JEST_TIMINGS_FILE = timingsFile;

    const tests = Object.keys(durations).map((rel) => fakeTest(join(packageRoot, rel)));
    const reversed = [...tests].reverse();
    const shards = [1, 2, 3, 4].map((shardIndex) =>
      sequencer.shard(tests, { shardIndex, shardCount: 4 }),
    );

    // Order independence across shards.
    for (let i = 1; i <= 4; i++) {
      expect(
        sequencer.shard(reversed, { shardIndex: i, shardCount: 4 }).map((test) => test.path),
      ).toEqual(shards[i - 1].map((test) => test.path));
    }

    // Complete partition.
    const combined = shards.flatMap((shard) => shard.map((test) => test.path));
    expect(combined.sort()).toEqual(tests.map((test) => test.path).sort());

    // LPT balances [100+10=110, 80+20=100, 70+30=100, 60+40=100].
    const totals = shards
      .map((shard) =>
        shard.reduce((sum, test) => sum + durations[`test/${basename(test.path)}`], 0),
      )
      .sort((a, b) => a - b);
    expect(totals).toEqual([100_000, 100_000, 100_000, 110_000]);
  });
});
