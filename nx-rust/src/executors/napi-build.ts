import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { hostTriple } from "../cargo/host-triple";
import { describeTriples, pickedTriples } from "../cargo/target-triples";
import { formatList, messageOf } from "../common";
import { napiBinaryName, napiHeaderFile, napiLoaderFile, napiTypesFile } from "../graph/napi";
import type { TargetCargoMetadata } from "../graph/targets";
import {
  type InstalledNapiCli,
  installedNapiCli,
  loadNapiCli,
  supportedNapiCli,
} from "../tools/napi-cli";
import { missingToolMessage, optionalTools } from "../tools/optional-tools";
import { cargoEnvironment } from "./cargo-invocation";
import { plainLine } from "./cargo-output";
import type { GroupMember, LiveOutput, MemberResult } from "./group-run";
import { artifactFail, runCdylibGroup, sharedLibraryMessage, singleCdylibFile } from "./wasm-build";

export interface NapiTask {
  crateFolder: string;
  cli: InstalledNapiCli;
  host: string;
  addon: string;
}

export class NapiTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NapiTaskError";
  }
}

const treePassFlags = new Set([
  "--workspace",
  "--all-features",
  "--no-default-features",
  "--locked",
]);

/** Pre-cargo checks for `napi-build`: shared library, package.json, header input, @napi-rs/cli 3.4+, host triple, and addon output name. */
// @mara implements REQ-ARTIFACT-TARGETS
// @mara implements REQ-DIAGNOSTICS
// @mara implements ADR-NAPI-RS-3
export function prepareNapiTask(
  task: string,
  crate: string,
  metadata: TargetCargoMetadata,
  crateFolder: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  cached: boolean,
  repositoryRoot = cwd,
): NapiTask {
  const fail: (msg: string) => never = (msg) => {
    throw new NapiTaskError(`${task}: ${msg}`);
  };
  if (metadata.sharedLibrary !== undefined) {
    throw new NapiTaskError(sharedLibraryMessage(task, crate, metadata.sharedLibrary, "the addon"));
  }
  if (!existsSync(join(crateFolder, "package.json"))) {
    fail(
      `the folder of ${crate} has no package.json, from which @napi-rs/cli reads the addon's napi settings, its binaryName among them, as napi build does. Add one, as the napi-rs templates have it, with the package's name and version.`,
    );
  }
  const header = napiHeaderFile(crateFolder, repositoryRoot);
  if (cached && header !== undefined && isAbsolute(header)) {
    fail(
      `the napi settings in the package.json of ${crate} name the dtsHeaderFile ${header}, which lies outside the repository, so that Nx cannot hash it and could restore index.d.ts with an older header. The task does not run, so that Nx stores no result for it. Move the header file into the repository, or write the header into dtsHeader.`,
    );
  }
  if (cached && header !== metadata.napiHeaderFile) {
    fail(
      `the napi settings in the package.json of ${crate} name the dtsHeaderFile ${header ?? "none"}, but the inputs of the cached napi-build hold ${metadata.napiHeaderFile ?? "none"}, so that its key could miss the header of index.d.ts. The task does not run, so that Nx stores no result for it. Run \`nx reset\` so that Nx creates the project graph again.`,
    );
  }
  const cli = installedNapiCli(crateFolder);
  if (cli === undefined) {
    const tool = optionalTools.find((candidate) => candidate.id === "napi");
    fail(
      tool === undefined
        ? "@napi-rs/cli is not installed."
        : missingToolMessage(tool, [`the napi-build target of the crate ${crate}`]),
    );
  }
  if (!supportedNapiCli(cli.version)) {
    fail(
      `the installed @napi-rs/cli is ${cli.version}, but napi-build post-processes Node addons with @napi-rs/cli 3, from 3.4.0, the first release that exports every function it calls. Install @napi-rs/cli 3.4.0 or a later 3.x release.`,
    );
  }
  const host = hostTriple(cwd, env);
  if (host === undefined) {
    fail(
      `\`rustc -vV\` names no host triple in the workspace root, and napi-build builds the addon for the host. Make sure that the toolchain that the workspace root selects is installed.`,
    );
  }
  const picked = pickedTriples(cwd, env);
  if (
    picked.kind === "unnamed" ||
    (picked.kind === "triples" && picked.triples.some((triple) => triple !== host))
  ) {
    fail(
      `napi-build builds Node addons for the host, ${host}, only, but Cargo's configuration or CARGO_BUILD_TARGET picks ${describeTriples(picked)} in the workspace root. Cross-compiling Node addons is not part of @convesoft/nx-rust 1; remove the setting for the workspace, or build the addon for other platforms with napi build outside Nx.`,
    );
  }
  let platform: string;
  try {
    platform = loadNapiCli(cli).parseTriple(host).platformArchABI;
  } catch (error) {
    fail(
      `@convesoft/nx-rust cannot load @napi-rs/cli ${cli.version} from ${cli.manifest}: ${messageOf(error)}.`,
    );
  }
  const addon = `${napiBinaryName(crateFolder)}.${platform}.node`;
  if (cached && metadata.napiAddon !== addon) {
    fail(
      `the installed @napi-rs/cli names the addon ${addon}, but the outputs of the cached napi-build name ${metadata.napiAddon ?? "no addon"}, so that Nx would not store the addon. The task does not run, so that Nx stores no result for it. Run \`nx reset\` so that Nx creates the project graph again.`,
    );
  }
  return { crateFolder, cli, host, addon };
}

interface CrateNode {
  name: string;
  version: string;
  children: Set<string>;
}

/**
 * Run a `napi-build` group: force-recompile `napi-derive` crates (via `napi_build::setup()`) into a
 * per-configuration type-def folder, verify every forced crate emitted type info, and post-process
 * each passing cdylib with `@napi-rs/cli`. Only `napi-build` sets `NAPI_TYPE_DEF_TMP_FOLDER`/`NAPI_FORCE_BUILD_*`.
 */
// @mara implements ADR-NAPI-SHARED-BUILD-DIR
export async function runNapiGroup(
  members: readonly GroupMember[],
  verbose = false,
  live: LiveOutput = "none",
): Promise<MemberResult[]> {
  const [first] = members;
  if (first === undefined) return [];
  const { cwd, directories } = first.invocation;
  const failAll = (msg: (task: string) => string) =>
    members.map((m) => ({ success: false, output: msg(m.prepared.task) }));
  if (directories === undefined) {
    return failAll(
      (t) =>
        `${t}: @convesoft/nx-rust has no report of Cargo's directories for this napi-build group.`,
    );
  }
  // Omit per-run stage flags so the type-def folder hash tracks only the compile configuration.
  const compile = first.invocation.unstagedArgs ?? first.invocation.args;
  const tree = cargoTree(compile, cwd, cargoEnvironment(first.invocation, first.prepared.env));
  if (typeof tree === "string") {
    return failAll(
      (t) =>
        `${t}: @convesoft/nx-rust could not ask cargo tree for the crates that the addon depends on, so it cannot tell which of them write type definitions. The task does not run, so that Nx stores no result for it.\n${tree}`,
    );
  }
  const closures = members.map((member) => {
    const root = [...tree.roots].find((key) => tree.nodes.get(key)?.name === member.prepared.crate);
    return root === undefined ? undefined : closure(tree.nodes, root);
  });
  // Exclude cargo-hakari's hack crate, which only unifies features and defines no #[napi] items.
  const napiCrates = closures.map((keys) =>
    (keys ?? [])
      .map((key) => tree.nodes.get(key) as CrateNode)
      .filter(
        (node) =>
          node.name !== first.prepared.hakariPackage &&
          [...node.children].some((child) => tree.nodes.get(child)?.name === "napi-derive"),
      ),
  );
  const results: (MemberResult | undefined)[] = members.map((member, index) => {
    if (closures[index] === undefined) {
      return artifactFail(
        member.prepared.task,
        `cargo tree does not list ${member.prepared.crate ?? "the crate"} among the crates of this napi-build group, so @convesoft/nx-rust cannot tell which crates write its type definitions.`,
      );
    }
    const other = napiCrates[index].flatMap((node) =>
      [...node.children]
        .map((child) => tree.nodes.get(child) as CrateNode)
        .filter((child) => child.name === "napi-derive" && !child.version.startsWith("v3."))
        .map((child) => `${node.name} depends on napi-derive ${child.version.slice(1)}`),
    );
    return other.length === 0
      ? undefined
      : {
          success: false,
          output: `${member.prepared.task}: ${formatList(other)}, but napi-build builds Node addons of napi-rs 3, whose crates use napi-derive 3. The task does not run, so that Nx stores no result for it. Upgrade the crates to napi-derive 3 and napi 3.`,
        };
  });
  const running = members.flatMap((member, index) =>
    results[index] === undefined ? [{ member, index }] : [],
  );
  if (running.length > 0) {
    const configuration = join(
      directories.build,
      "nx-rust",
      "napi",
      createHash("sha256")
        .update(JSON.stringify([cwd, compile]))
        .digest("hex")
        .slice(0, 16),
    );
    const types = join(configuration, "types");
    rmSync(types, { recursive: true, force: true });
    mkdirSync(types, { recursive: true });
    const value = randomUUID();
    const variables: Record<string, string> = { NAPI_TYPE_DEF_TMP_FOLDER: types };
    for (const { index } of running) {
      for (const node of napiCrates[index]) {
        variables[`NAPI_FORCE_BUILD_${node.name.toUpperCase().replace(/-/g, "_")}`] = value;
      }
    }
    const built = await runCdylibGroup(
      running.map(({ member }) => ({
        ...member,
        invocation: { ...member.invocation, env: { ...member.invocation.env, ...variables } },
      })),
      verbose,
      live,
      /\.(so|dylib|dll)$/,
      (member, reported, at) => {
        const crates = napiCrates[running[at].index].map((node) => node.name);
        const missing = crates.filter((name) => !existsSync(join(types, name)));
        if (missing.length > 0) {
          const named = formatList(missing);
          const one = missing.length === 1;
          return artifactFail(
            member.prepared.task,
            `${named}, which the addon is or depends on, ${one ? "uses" : "use"} napi-derive but wrote no type information while napi-build compiled ${one ? "it" : "them"}, so napi-build cannot tell which of ${one ? "its" : "their"} #[napi] items the addon has. Either the build script of ${named} does not run napi_build::setup(), which alone lets napi-build compile ${one ? "it" : "them"} again, or ${one ? "it has" : "they have"} no #[napi] item left and should drop ${one ? "its" : "their"} dependency on napi-derive.`,
          );
        }
        return postProcess(
          member,
          reported,
          types,
          join(configuration, "tasks", member.prepared.crate ?? ""),
          crates,
        );
      },
    );
    running.forEach(({ index }, at) => {
      results[index] = built[at];
    });
  }
  return results as MemberResult[];
}

function cargoTree(
  compile: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { nodes: Map<string, CrateNode>; roots: Set<string> } | string {
  const args = ["tree", "-e", "normal", "--prefix", "depth", "-f", "{p}"];
  for (let at = 0; at < compile.length; at++) {
    const word = compile[at];
    if (word === "-p" || word === "--features" || word === "--config") {
      // `--config` carries the `cargo` strategy's feature unification.
      args.push(word, compile[++at]);
    } else if (word.startsWith("-Z") || treePassFlags.has(word)) {
      args.push(word);
    }
  }
  const run = spawnSync("cargo", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status !== 0) {
    return `cargo ${args.join(" ")} failed: ${(run.stderr ?? "").trim() || (run.error?.message ?? `status ${run.status}`)}`;
  }
  const nodes = new Map<string, CrateNode>();
  const roots = new Set<string>();
  const stack: string[] = [];
  for (const line of run.stdout.split("\n")) {
    const match = /^(\d+)(\S+) (v\S+)(.*)$/.exec(plainLine(line));
    if (match === null) continue;
    const depth = Number(match[1]);
    const key = `${match[2]} ${match[3]}${match[4].replace(/ \(\*\)$/, "").replace(/ \(proc-macro\)/, "")}`;
    if (!nodes.has(key)) nodes.set(key, { name: match[2], version: match[3], children: new Set() });
    stack[depth] = key;
    stack.length = depth + 1;
    if (depth === 0) roots.add(key);
    else nodes.get(stack[depth - 1])?.children.add(key);
  }
  return { nodes, roots };
}

function closure(nodes: ReadonlyMap<string, CrateNode>, root: string): string[] {
  const seen = new Set<string>([root]);
  for (const key of seen) {
    for (const child of nodes.get(key)?.children ?? []) seen.add(child);
  }
  return [...seen];
}

async function postProcess(
  member: GroupMember,
  reported: readonly string[],
  types: string,
  folder: string,
  crates: readonly string[],
): Promise<MemberResult> {
  const { prepared, invocation } = member;
  const napi = prepared.napi as NapiTask;
  const task = prepared.task;
  try {
    const cli = loadNapiCli(napi.cli);
    const config = await cli.readNapiConfig(join(napi.crateFolder, "package.json"));
    const addon = `${config.binaryName}.${cli.parseTriple(napi.host).platformArchABI}.node`;
    if (addon !== napi.addon) {
      return artifactFail(
        task,
        `@napi-rs/cli names the addon ${addon}, but napi-build expected ${napi.addon} from the crate's package.json.`,
      );
    }
    for (const file of [napi.addon, napiLoaderFile, napiTypesFile]) {
      rmSync(join(napi.crateFolder, file), { force: true });
    }
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    for (const crate of crates) copyFileSync(join(types, crate), join(folder, crate));
    const file = singleCdylibFile(member, reported, {
      singular: "cdylib library",
      plural: "cdylib libraries",
      noneReason: "napi-build has no library to copy to the addon",
      manyReason: "napi-build cannot tell which one is the addon",
    });
    if (typeof file !== "string") return file;
    copyFileSync(file, join(napi.crateFolder, napi.addon));
    const typeDef = (invocation.package?.dependencies ?? []).some(
      (dep) =>
        dep.name === "napi-derive" &&
        (dep.uses_default_features !== false || (dep.features ?? []).includes("type-def")),
    );
    // Order WASI targets as `napi build` does: threaded flavour first.
    const wasi = config.targets.filter((target) => target.platform === "wasi");
    const wasiFlavors = [
      ...new Set(
        [
          ...wasi.filter((t) => t.triple === "wasm32-wasip1-threads"),
          ...wasi.filter((t) => t.triple !== "wasm32-wasip1-threads"),
        ].map((t) => t.platformArchABI),
      ),
    ];
    let exports: string[] = [];
    if (typeDef) {
      const generated = await cli.generateTypeDef({
        typeDefDir: folder,
        configDtsHeader: config.dtsHeader,
        configDtsHeaderFile: config.dtsHeaderFile,
        constEnum: config.constEnum,
        runtimeStringEnum: config.runtimeStringEnum,
        cwd: napi.crateFolder,
        declareBindingTarget: (names) => wasiFlavors.length > 0 || names.length > 0,
      });
      writeFileSync(join(napi.crateFolder, napiTypesFile), generated.dts, "utf8");
      exports = generated.exports;
    }
    await cli.writeJsBinding({
      platform: true,
      idents: exports,
      binaryName: config.binaryName,
      packageName: config.packageName,
      version: prepared.env.npm_new_version ?? config.packageJson.version,
      outputDir: napi.crateFolder,
      wasiFlavors,
    });
    const written = [napi.addon, napiLoaderFile, napiTypesFile].filter((name) =>
      existsSync(join(napi.crateFolder, name)),
    );
    return { success: true, output: `${task}: wrote ${formatList(written)}.` };
  } catch (error) {
    return artifactFail(
      task,
      `@napi-rs/cli ${napi.cli.version} could not write the addon's files: ${messageOf(error)}.`,
    );
  }
}
