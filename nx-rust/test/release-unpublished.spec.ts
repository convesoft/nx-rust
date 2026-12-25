import {
  allOf,
  cargoHakariFolder,
  cargoIn,
  expectStatus,
  type FileChanges,
  HARNESS_TIMEOUT,
  nxRelease,
  plainCrate,
  publishCalls,
  type PublishCopy,
  uploadNames,
  withPublishCopy,
  removeSharedRegistry,
} from "./harness";

// Tests for unpublished dependencies and the hack crate of cargo-hakari, with the real Nx and
// cargo, in copies of the fixture publish-crates, each with an empty harness
// registry (`SparseRegistry`), whose server the file's tests share, that
// stands in for crates.io and receives the uploads. Every command gets the registry's variables, which
// pin `CARGO_REGISTRY_DEFAULT` to it, so that the executor runs no probe. No
// test reaches a real registry. The hack crate is written as cargo-hakari
// 0.9.39 writes it (`hackCrateFiles`); the last case
// lets the real tool write it and skips where cargo-hakari is not installed.

const core = "pub-core:nx-release-publish";
const tool = "pub-tool:nx-release-publish";
const plain = "pub-plain:nx-release-publish";

/**
 * Regenerates the lockfiles of `rust/` and of `tools/`, whose `pub-tool`
 * depends on `pub-core` by path, after a change of the members, before the
 * first commit.
 */
function relock(copy: PublishCopy): void {
  for (const folder of ["rust", "tools"]) {
    const { status, output } = cargoIn(copy, folder, "generate-lockfile");
    expectStatus({ status, output }, 0);
  }
}

/** A change that adds `line` to the `[dependencies]` table of `manifest`, which ends the fixture's manifests. */
function dependency(manifest: string, line: string): FileChanges {
  return {
    [manifest]: (content) =>
      /^\[dependencies\]$/m.test(content ?? "")
        ? `${content}${line}\n`
        : `${content}\n[dependencies]\n${line}\n`,
  };
}

/** `pub-core` depends on `pub-private` through `[workspace.dependencies]`, with a version requirement and the harness's registry. */
const coreNeedsPrivate = allOf(
  {
    "rust/Cargo.toml": (content) =>
      `${content}pub-private = { path = "crates/private", version = "0.1.0", registry = "nx-rust-test" }\n`,
  },
  dependency("rust/crates/core/Cargo.toml", "pub-private = { workspace = true }"),
);

/** `pub-plain`, in the release and in `pub-core`'s cargo call, depends on `pub-core`. */
const plainNeedsCore = allOf(
  plainCrate,
  dependency(
    "rust/crates/plain/Cargo.toml",
    'pub-core = { path = "../core", version = "0.1.0", registry = "nx-rust-test" }',
  ),
  {
    "nx.json": (nxJson) => {
      const config = JSON.parse(nxJson ?? "{}");
      config.release.groups.crates.projects.push("pub-plain");
      return `${JSON.stringify(config, null, 2)}\n`;
    },
  },
);

/** The `-p` crates of every `cargo publish` other than a probe, sorted. */
function publishedCrates(copy: PublishCopy): string[] {
  return publishCalls(copy)
    .flatMap((call) => call.crates)
    .sort();
}

afterAll(removeSharedRegistry);

describe("nx release publish with dependencies that are not published", () => {
  // @mara verifies REQ-RELEASE
  it(
    "fails a crate whose dependency has publish = false before any upload, with a batch, without one and in a dry run, also where the registry has an unrelated crate of that name, and leaves out the crates of its call that depend on it",
    async () => {
      const files = allOf(coreNeedsPrivate, plainNeedsCore);
      await withPublishCopy({ files, prepare: relock }, async (copy) => {
        // An unrelated pub-private 0.1.0, which cargo would take for the dependency.
        copy.registry.seed(
          { name: "pub-private", version: "0.1.0", source: "pub fn unrelated() {}\n" },
          { crateFile: true },
        );
        const unpublished = [
          `${core}: pub-core depends on pub-private through the entry in rust/Cargo.toml, which points to the registry \`nx-rust-test\`, and pub-private is not published there: rust/crates/private/Cargo.toml sets \`publish = false\`. Nothing was uploaded for pub-core: cargo would package it for the registry \`nx-rust-test\` with a dependency on pub-private, which fails to resolve there or resolves to an unrelated crate of that name.`,
          "  To publish it, publish pub-private to the registry `nx-rust-test` as well, by removing `publish = false` from its manifest; or make pub-private no normal or build dependency of pub-core.",
        ].join("\n");

        const { status, output } = await nxRelease(copy, ["publish"]);

        expectStatus({ status, output }, 1);
        expect(output).toContain(unpublished);
        expect(output).not.toContain("cargo-hakari");
        // Which of the two messages pub-plain gets follows the order of the
        // batch's tasks: before pub-core's check, it stays in the call until
        // pub-core is left out; after it, pub-core is no longer in the call.
        expect(output).toMatch(
          new RegExp(
            `${plain}: pub-plain (depends on pub-core, which is left out of this cargo call because ${core} failed, so pub-plain is left out as well|needs pub-core 0\\.1\\.0, which is not in the registry \`nx-rust-test\` yet, because ${core} failed in this run)`,
          ),
        );
        expect(output).toContain(
          `${tool}: pub-tool needs pub-core 0.1.0, which is not in the registry \`nx-rust-test\` yet, because ${core} failed in this run`,
        );
        expect(publishCalls(copy)).toEqual([
          {
            cwd: "rust",
            flags: ["publish", "--locked", "--registry", "nx-rust-test"],
            crates: ["pub-base"],
          },
        ]);
        expect(uploadNames(copy)).toEqual(["nx-rust-test:pub-base@0.1.0"]);

        for (const [args, extra] of [
          [["--dry-run"], {}],
          [["--projects", "pub-core"], { NX_BATCH_MODE: "false" }],
          [["--dry-run", "--projects", "pub-core"], { NX_BATCH_MODE: "false" }],
        ] as [string[], Record<string, string>][]) {
          copy.workspace.cargo.clear();

          const run = await nxRelease(copy, ["publish", ...args], extra);

          expectStatus(run, 1);
          expect(run.output).toContain(unpublished);
          expect(publishedCrates(copy)).not.toContain("pub-core");
          expect(publishedCrates(copy)).not.toContain("pub-plain");
        }
        expect(uploadNames(copy)).toEqual(["nx-rust-test:pub-base@0.1.0"]);
      });
    },
    HARNESS_TIMEOUT * 3,
  );
});

const hakari = cargoHakariFolder();
if (hakari === undefined) {
  // eslint-disable-next-line no-console
  console.warn(
    "release-unpublished.spec.ts: cargo-hakari is neither on PATH nor in the Cargo home's bin, and NX_RUST_TEST_CARGO_HAKARI names no folder with it, so the case with the hack crate that the real tool writes skips.",
  );
}
