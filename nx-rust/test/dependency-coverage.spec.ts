import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { previousRecordProblem } from "../src/executors/baseline";
import { type BaselineContext, writeContextRecord } from "../src/executors/baseline-context";
import {
  configuredWrapper,
  localCoverageVariables,
  resolvedMetadata,
  uninstrumentedFolders,
} from "../src/executors/dependency-coverage";

// skipDependencyCoverage: which rustc calls lose the instrumentation, and which wrapper of the
// repository still runs. affected-coverage.spec.ts collects with it through the real cargo-affected.

describe("collecting without the coverage of dependencies", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust wrapper-")));
    home = join(root, "cargo home");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const write = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const program = (path: string, text: string) => {
    const file = write(path, `#!/bin/sh\n${text}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  it("removes the flag for the listed crates only, keeps every other argument, and runs the repository's wrapper", () => {
    const rustc = program("rustc", `printf '<%s>' "$@"`);
    const cache = program("my 'cache", `printf 'cache '; exec "$@"`);
    const listed = join(home, "registry/src/index/serde-1.0.0");
    const run = (manifest: string | undefined, wrapper: string, args: string[]) => {
      const variables = localCoverageVariables(root, wrapper, [join(home, "git/leaf"), listed]);
      const result = spawnSync(variables.RUSTC_WRAPPER, [rustc, ...args], {
        env: { PATH: process.env.PATH, ...variables, CARGO_MANIFEST_DIR: manifest },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      return result.stdout;
    };
    const args = ["-C", "opt-level=1", "-C", "instrument-coverage", "--cfg", 'a="b c"', "", "-C"];
    const all = '<-C><opt-level=1><-C><instrument-coverage><--cfg><a="b c"><><-C>';
    const stripped = '<-C><opt-level=1><--cfg><a="b c"><><-C>';

    expect(run(listed, "", args)).toBe(stripped);
    expect(run(join(home, "git/leaf"), cache, args)).toBe(`cache ${stripped}`);
    expect(run(listed, "", ["-Cinstrument-coverage", "a.rs"])).toBe("<a.rs>");
    // A crate that is not listed, folders around a listed one, and a query of cargo without a crate.
    for (const manifest of [
      join(root, "crates/a"),
      `${listed}/sub`,
      dirname(listed),
      "",
      undefined,
    ]) {
      expect(run(manifest, "", args)).toBe(all);
    }
    expect(run(join(root, "crates/a"), cache, args)).toBe(`cache ${all}`);
  });

  it("lists registry and git crates, but none that reaches a local crate or is vendored", () => {
    const registry = "registry+https://github.com/rust-lang/crates.io-index";
    const pkg = (id: string, source: string | null) => ({
      id,
      source,
      manifest_path: join(root, id, "Cargo.toml"),
    });
    write("vendored/.cargo-checksum.json", "{}");
    expect(
      uninstrumentedFolders({
        packages: [
          pkg("app", null),
          pkg("patched", null),
          pkg("serde", registry),
          pkg("leaf", "git+file:///leaf#abc"),
          pkg("uses-patched", registry),
          pkg("above", registry),
          pkg("vendored", registry),
          pkg("uses-vendored", "git+file:///other#abc"),
        ],
        resolve: {
          nodes: [
            { id: "app", dependencies: ["above", "serde", "vendored"] },
            { id: "above", dependencies: ["uses-patched"] },
            { id: "uses-patched", dependencies: ["patched", "leaf"] },
            { id: "patched", dependencies: ["leaf"] },
            { id: "serde", dependencies: [] },
            { id: "leaf", dependencies: [] },
            { id: "vendored", dependencies: [] },
            { id: "uses-vendored", dependencies: ["vendored"] },
          ],
        },
      }),
    ).toEqual([join(root, "leaf"), join(root, "serde")]);
  });

  it("follows a dependency's optional dependency that a feature of the collection turns on", () => {
    const crate = (path: string, name: string, rest: string) => {
      write(
        `${path}/Cargo.toml`,
        `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`,
      );
      write(`${path}/src/lib.rs`, "");
    };
    crate("outside/optional", "optional", "");
    crate(
      "outside/mid",
      "mid",
      '[features]\nlocal = ["dep:optional"]\n[dependencies]\noptional = { path = "../optional", optional = true }\n',
    );
    crate("rust", "app", '[workspace]\n[dev-dependencies]\nmid = { path = "../outside/mid" }\n');
    // Metadata lists the packages that the resolved graph reaches, and no others.
    const reachesOptional = (features?: string[]) =>
      resolvedMetadata(join(root, "rust"), process.env, { locked: false, features }).packages.some(
        (pkg) => pkg.manifest_path === join(root, "outside/optional/Cargo.toml"),
      );
    expect(reachesOptional()).toBe(false);
    expect(reachesOptional(["mid/local"])).toBe(true);
  });

  it("finds the wrapper as cargo does, and refuses where cargo's versions differ or a file cannot be read", () => {
    const env = { CARGO_HOME: home };
    expect(configuredWrapper(root, env)).toEqual({ wrapper: "" });
    write(".cargo/config.toml", '[build]\nrustc-wrapper = "tools/wrap"\n');
    expect(configuredWrapper(root, env)).toEqual({ wrapper: join(root, "tools/wrap") });
    expect(configuredWrapper(root, { ...env, CARGO_BUILD_RUSTC_WRAPPER: "sccache" })).toEqual({
      wrapper: "sccache",
    });
    expect(
      configuredWrapper(root, { ...env, CARGO_BUILD_RUSTC_WRAPPER: "sccache", RUSTC_WRAPPER: "" }),
    ).toEqual({ wrapper: "" });

    const included = write(".cargo/more.toml", '[build]\nrustc-wrapper = "sccache"\n');
    write(".cargo/config.toml", 'include = ["more.toml"]\n');
    expect(configuredWrapper(root, env)).toEqual({ problem: expect.stringContaining(included) });
    write(".cargo/config.toml", "[build\n");
    expect(configuredWrapper(root, env)).toEqual({
      problem: expect.stringContaining("cannot be read"),
    });
  });

  // @mara verifies ADR-AFFECTED-BASELINE-CONTEXT
  it("collects everything after the option changed", () => {
    const plain: BaselineContext = {
      version: 2,
      cargo: {
        features: [],
        allFeatures: false,
        noDefaultFeatures: false,
        profile: null,
        target: null,
      },
      triple: "host x",
      env: {},
      runtime: {},
    };
    const local: BaselineContext = { ...plain, skipDependencyCoverage: true };
    writeContextRecord(root, plain);
    expect(previousRecordProblem(root, plain, false)).toBeUndefined();
    expect(previousRecordProblem(root, local, false)).toContain(
      "ran without the option skipDependencyCoverage",
    );
    writeContextRecord(root, local);
    expect(previousRecordProblem(root, local, false)).toBeUndefined();
    expect(previousRecordProblem(root, plain, false)).toContain(
      "ran with the option skipDependencyCoverage",
    );
  });
});
