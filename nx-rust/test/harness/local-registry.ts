import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitIn, testEnvironment } from "./environment";
import type { IndexEntry } from "./registry-server.mjs";

export interface RegistryDependency {
  name: string;
  req: string;
  package?: string;
  optional?: boolean;
}

export interface RegistryCrate {
  name: string;
  version: string;
  dependencies?: RegistryDependency[];
  features?: Record<string, string[]>;
  source?: string;
}

/**
 * Local git-index Cargo registry replacing crates.io via `file://` URLs
 * (Cargo 1.91 `cargo vendor` fails on `local-registry` sources).
 */
export class LocalRegistry {
  readonly cargoHome: string;
  private readonly index: string;
  private readonly crates: string;
  private uncommitted = true;

  private constructor(readonly base: string) {
    this.index = join(base, "index");
    this.crates = join(base, "crates");
    this.cargoHome = join(base, "home");
    for (const folder of [this.index, this.crates, this.cargoHome]) {
      mkdirSync(folder, { recursive: true });
    }
    writeFileSync(
      join(this.index, "config.json"),
      `${JSON.stringify({ dl: `file://${this.crates}/{crate}-{version}.crate` })}\n`,
    );
    gitIn(this.index, ["init", "-q"]);
    writeFileSync(
      join(this.cargoHome, "config.toml"),
      `[source.crates-io]\nreplace-with = "local"\n\n[source.local]\nregistry = "file://${this.index}"\n`,
    );
  }

  static create(crates: readonly RegistryCrate[] = []): LocalRegistry {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "nx-rust-registry-")));
    try {
      const registry = new LocalRegistry(base);
      for (const crate of crates) {
        registry.add(crate);
      }
      registry.commit("config and crates");
      return registry;
    } catch (error) {
      rmSync(base, { recursive: true, force: true });
      throw error;
    }
  }

  publish(crate: RegistryCrate): void {
    this.add(crate);
    this.commit(`${crate.name} ${crate.version}`);
  }

  private add(crate: RegistryCrate): void {
    if ((crate.dependencies ?? []).length > 0 && this.uncommitted) {
      this.commit("crates");
    }
    const packaged = packageRegistryCrate(
      crate,
      join(this.base, "sources", `${crate.name}-${crate.version}`),
      testEnvironment({ CARGO_HOME: this.cargoHome }),
    );
    const crateFile = join(this.crates, `${crate.name}-${crate.version}.crate`);
    copyFileSync(packaged, crateFile);
    const entry = registryIndexEntry(
      crate,
      createHash("sha256").update(readFileSync(crateFile)).digest("hex"),
    );
    const indexFile = join(this.index, ...indexPath(crate.name));
    mkdirSync(dirname(indexFile), { recursive: true });
    let lines = "";
    try {
      lines = readFileSync(indexFile, "utf8");
    } catch {
      // First version of this crate.
    }
    writeFileSync(indexFile, `${lines}${JSON.stringify(entry)}\n`);
    this.uncommitted = true;
  }

  private commit(message: string): void {
    gitIn(this.index, ["add", "-A"]);
    gitIn(this.index, ["commit", "-q", "-m", message]);
    this.uncommitted = false;
  }

  remove(): void {
    if (!process.env.NX_RUST_KEEP_FIXTURES) {
      rmSync(this.base, { recursive: true, force: true });
    }
  }
}

export function packageRegistryCrate(
  crate: RegistryCrate,
  folder: string,
  env: NodeJS.ProcessEnv,
): string {
  mkdirSync(join(folder, "src"), { recursive: true });
  const dependencies = crate.dependencies ?? [];
  writeFileSync(
    join(folder, "Cargo.toml"),
    [
      "[package]",
      `name = "${crate.name}"`,
      `version = "${crate.version}"`,
      'edition = "2021"',
      'description = "A crate of the tests\' registry"',
      'license = "MIT"',
      "",
      "[dependencies]",
      ...dependencies.map(
        (dependency) =>
          `${dependency.name} = { version = ${JSON.stringify(dependency.req)}${dependency.package === undefined ? "" : `, package = "${dependency.package}"`}${dependency.optional ? ", optional = true" : ""} }`,
      ),
      "",
      "[features]",
      ...Object.entries(crate.features ?? {}).map(
        ([feature, enables]) => `${feature} = ${JSON.stringify(enables)}`,
      ),
      "",
    ].join("\n"),
  );
  writeFileSync(join(folder, "src", "lib.rs"), crate.source ?? "");
  execFileSync("cargo", ["package", "--allow-dirty", "--no-verify", "--quiet"], {
    cwd: folder,
    env,
    stdio: "pipe",
  });
  return join(folder, "target", "package", `${crate.name}-${crate.version}.crate`);
}

export function registryIndexEntry(crate: RegistryCrate, cksum: string): IndexEntry {
  return {
    name: crate.name,
    vers: crate.version,
    deps: (crate.dependencies ?? []).map((dependency) => ({
      name: dependency.name,
      req: dependency.req,
      features: [],
      optional: dependency.optional ?? false,
      default_features: true,
      target: null,
      kind: "normal",
      ...(dependency.package === undefined ? {} : { package: dependency.package }),
    })),
    cksum,
    features: crate.features ?? {},
    yanked: false,
  };
}

export function indexPath(name: string): string[] {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return [String(lower.length), lower];
  if (lower.length === 3) return ["3", lower[0], lower];
  return [lower.slice(0, 2), lower.slice(2, 4), lower];
}
