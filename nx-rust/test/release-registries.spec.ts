import {
  allOf,
  cargoIn,
  expectStatus,
  type FileChanges,
  HARNESS_TIMEOUT,
  isProbe,
  nxRelease,
  plainCrate,
  publishCalls,
  type PublishCopy,
  publishList,
  registryCalls,
  registryKeyManifests,
  replacing,
  uploadNames,
  withPublishCopy,
  withReleaseGroups,
  removeSharedRegistry,
} from "./harness";

// Release checks: which registry the plugin's publish
// executor publishes each crate to, and when it refuses to, with the real Nx
// and cargo, in copies of the fixture publish-crates. The harness serves
// three registries on one server, its own and `alpha` and `beta`
// (`SparseRegistry`), and every Cargo home that a case chooses replaces
// crates.io with the harness's own and makes the server the proxy, which
// refuses every other host. Where a case leaves `CARGO_REGISTRY_DEFAULT`
// unset, the executor probes cargo; a case that names crates.io leaves it
// replaced, so that no lookup goes there. No test reaches a real registry,
// and no cargo call that the wrapper logs carries `--registry crates-io`.

const base = "pub-base:nx-release-publish";
const core = "pub-core:nx-release-publish";
const tool = "pub-tool:nx-release-publish";
const plain = "pub-plain:nx-release-publish";

/** The fixture with every entry on a crate of the repository naming `name` in place of the harness registry. */
function entriesNaming(name: string): FileChanges {
  return replacing(registryKeyManifests, 'registry = "nx-rust-test"', `registry = "${name}"`);
}

/** Regenerates the lockfile of `rust/` after a change of its members, before the first commit. */
function relock(copy: PublishCopy): void {
  const { status, output } = cargoIn(copy, "rust", "generate-lockfile");
  expectStatus({ status, output }, 0);
}

/** Checks that no cargo call that the wrapper logged carried `--registry crates-io`. */
function expectNoCratesIoFlag(copy: PublishCopy): void {
  for (const call of copy.workspace.cargoCalls()) {
    expect(call.args.join(" ")).not.toContain("--registry crates-io");
  }
}

/** The publish and lookup calls that name a registry with `--registry`, as that name. */
function namedRegistries(copy: PublishCopy): string[] {
  return registryCalls(copy)
    .filter((call) => !isProbe(call))
    .map((call) => call.args[call.args.indexOf("--registry") + 1] ?? "(none)");
}

afterAll(removeSharedRegistry);

describe("the registries of nx release publish", () => {
  // @mara verifies REQ-RELEASE
  it(
    "probes, verifies, uploads and skips existing versions with Cargo colours and hyperlinks",
    async () => {
      await withPublishCopy({ registryEnv: { registryDefault: null } }, async (copy) => {
        const env = { CARGO_TERM_COLOR: "always", CARGO_TERM_HYPERLINKS: "true" };
        const dry = await nxRelease(copy, ["publish", "--dry-run"], env);
        expectStatus(dry, 0);
        expect(registryCalls(copy).some(isProbe)).toBe(true);
        expect(dry.output).toContain("Verifying pub-core v0.1.0");
        expect(uploadNames(copy)).toEqual([]);

        const published = await copy.workspace.nx(["release", "publish"], { ...copy.env, ...env });
        expectStatus(published, 0);
        expect(published.output).toContain("Uploaded\u001b[");
        expect(uploadNames(copy)).toEqual([
          "nx-rust-test:pub-base@0.1.0",
          "nx-rust-test:pub-core@0.1.0",
          "nx-rust-test:pub-tool@0.1.0",
        ]);

        copy.workspace.cargo.clear();
        const again = await nxRelease(copy, ["publish"], env);
        expectStatus(again, 0);
        expect(again.output).toContain("pub-base 0.1.0 is in the registry `nx-rust-test` already");
        expect(publishCalls(copy)).toEqual([]);
      });
    },
    HARNESS_TIMEOUT,
  );

  it(
    "publishes every crate to the registry that CARGO_REGISTRY_DEFAULT names, without a probe, and fails a crate whose publish list leaves it out",
    async () => {
      const files = allOf(entriesNaming("alpha"), publishList("tools/Cargo.toml", ["beta"]));
      await withPublishCopy({ files, registryEnv: { registryDefault: "alpha" } }, async (copy) => {
        const { status, output } = await nxRelease(copy, ["publish"]);

        expectStatus({ status, output }, 1);
        expect(registryCalls(copy).filter(isProbe)).toEqual([]);
        expect(new Set(namedRegistries(copy))).toEqual(new Set(["alpha"]));
        expect(uploadNames(copy)).toEqual(["alpha:pub-base@0.1.0", "alpha:pub-core@0.1.0"]);
        expect(
          copy.registry
            .uploads("alpha")[1]
            .metadata.deps.map((dependency) => dependency.registry ?? null),
        ).toEqual([null]);
        expect(output).toContain(
          `${tool}: CARGO_REGISTRY_DEFAULT names the registry \`alpha\`, which the publish list of pub-tool in tools/Cargo.toml, ["beta"], leaves out, so cargo would refuse to publish it`,
        );
        expectNoCratesIoFlag(copy);
      });
    },
    HARNESS_TIMEOUT * 2,
  );

  // @mara verifies ADR-PUBLISH-REPLACED-CRATES-IO
  it(
    "without a default, asks cargo once per workspace and publish list, publishes the crates of each registry with a call of their own, and fails a crate for crates.io that the configuration replaces",
    async () => {
      const files = allOf(
        entriesNaming("alpha"),
        plainCrate,
        publishList("rust/crates/base/Cargo.toml", ["alpha"]),
        publishList("rust/crates/core/Cargo.toml", ["alpha"]),
        publishList("rust/crates/private/Cargo.toml", ["beta"]),
        withReleaseGroups({ crates: ["pub-base", "pub-core", "pub-private", "pub-plain"] }),
      );
      await withPublishCopy(
        { files, registryEnv: { registryDefault: null, home: "no-default" }, prepare: relock },
        async (copy) => {
          const dryRun = await nxRelease(copy, [
            "publish",
            "--dry-run",
            "--projects",
            "pub-base,pub-core,pub-private",
          ]);
          expectStatus(dryRun, 0);
          expect(
            registryCalls(copy)
              .filter(isProbe)
              .map((call) => call.args),
          ).toEqual([
            [
              "publish",
              "--dry-run",
              "--no-verify",
              "--locked",
              "-p",
              expect.stringMatching(/^pub-(base|core)$/),
            ],
            ["publish", "--dry-run", "--no-verify", "--locked", "-p", "pub-private"],
          ]);
          expect(copy.registry.allUploads()).toEqual([]);
          copy.workspace.cargo.clear();

          const { status, output } = await nxRelease(copy, ["publish"]);

          expectStatus({ status, output }, 1);
          expect(registryCalls(copy).filter(isProbe)).toHaveLength(3);
          expect(publishCalls(copy)).toEqual([
            {
              cwd: "rust",
              flags: ["publish", "--locked", "--registry", "alpha"],
              crates: ["pub-base", "pub-core"],
            },
            {
              cwd: "rust",
              flags: ["publish", "--locked", "--registry", "beta"],
              crates: ["pub-private"],
            },
          ]);
          expect(uploadNames(copy)).toEqual([
            "alpha:pub-base@0.1.0",
            "alpha:pub-core@0.1.0",
            "beta:pub-private@0.1.0",
          ]);
          // The crate in beta depends on alpha's crate.
          expect(
            copy.registry.uploads("beta")[0].metadata.deps.map((dependency) => dependency.registry),
          ).toEqual([copy.registry.named.alpha.indexUrl]);
          expect(output).toContain("crates-io is replaced with remote registry nx-rust-test");
          expect(output).toContain(
            "Publish pub-plain to crates.io from a job whose Cargo configuration does not replace crates.io",
          );
          expect(output).toMatch(
            new RegExp(
              `${plain}: cargo could not tell which registry it would publish pub-plain to`,
            ),
          );
          expectNoCratesIoFlag(copy);
        },
      );
    },
    HARNESS_TIMEOUT * 3,
  );

  it(
    "sends a crate without a list to registry.default from a configuration file, and fails a crate whose list leaves that registry out with cargo's message",
    async () => {
      const files = allOf(
        entriesNaming("alpha"),
        plainCrate,
        publishList("rust/crates/base/Cargo.toml", ["alpha"]),
        withReleaseGroups({ crates: ["pub-base", "pub-plain"] }),
        { "rust/.cargo/config.toml": '[registry]\ndefault = "beta"\n' },
      );
      await withPublishCopy(
        { files, registryEnv: { registryDefault: null, home: "no-default" }, prepare: relock },
        async (copy) => {
          const { status, output } = await nxRelease(copy, ["publish"]);

          expectStatus({ status, output }, 1);
          expect(uploadNames(copy)).toEqual(["beta:pub-plain@0.1.0"]);
          expect(output).toContain(
            "The registry `beta` is not listed in the `package.publish` value in Cargo.toml.",
          );
          expect(output).toContain(
            `${base}: cargo could not tell which registry it would publish pub-base to`,
          );
        },
      );
    },
    HARNESS_TIMEOUT * 2,
  );

  it(
    "fails an upload to alpha with cargo's message when only CARGO_REGISTRY_TOKEN holds alpha's token",
    async () => {
      await withPublishCopy(
        { files: entriesNaming("alpha"), registryEnv: { registryDefault: "alpha" } },
        async (copy) => {
          const { status, output } = await nxRelease(copy, ["publish", "--projects", "pub-base"], {
            CARGO_REGISTRIES_ALPHA_TOKEN: undefined,
            CARGO_REGISTRY_TOKEN: copy.registry.named.alpha.token,
          });

          expectStatus({ status, output }, 1);
          expect(output).toContain("CARGO_REGISTRIES_ALPHA_TOKEN");
          expect(copy.registry.allUploads()).toEqual([]);
        },
      );
    },
    HARNESS_TIMEOUT,
  );

  // @mara verifies ADR-PUBLISH-REGISTRY-OPTION
  it(
    "fails each crate's task that receives nx release publish --registry before cargo runs, also in a dry run",
    async () => {
      await withPublishCopy({}, async (copy) => {
        for (const args of [[], ["--dry-run"]]) {
          copy.workspace.cargo.clear();
          const { status, output } = await nxRelease(copy, [
            "publish",
            "--registry",
            "https://npm.example.com/",
            ...args,
          ]);

          expectStatus({ status, output }, 1);
          for (const task of [base, core, tool]) {
            expect(output).toContain(
              `${task}: the option \`registry\` (https://npm.example.com/) was passed to \`nx release publish\`, and nx-rust does not map it to a Cargo registry.`,
            );
          }
          expect(output).toContain(
            'Cargo chooses the registry itself: set `publish = ["<name>"]` in the crate\'s Cargo.toml or `registry.default` in .cargo/config.toml, or run `CARGO_REGISTRY_DEFAULT=<name> nx release publish` for one run. Dependencies on crates of this repository then need `registry = "<name>"` in their entries.',
          );
          expect(output).toContain(
            "To give npm packages alone a registry, publish them in a run of their own (`nx release publish --groups <group> --registry <url>`) or set it in .npmrc.",
          );
          expect(registryCalls(copy)).toEqual([]);
          expect(copy.registry.allUploads()).toEqual([]);
        }
      });
    },
    HARNESS_TIMEOUT * 2,
  );
});
