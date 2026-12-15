import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse } from "smol-toml";
import { compareText, isRecord, messageOf } from "../common";
import { hostTriple } from "../cargo/host-triple";
import type { CargoDependency, CargoPackage } from "../cargo/metadata";
import type { CargoDiscovery, CargoWorkspace } from "./discovery";
import { describeWorkspaces } from "./discovery";
import { memoizedRealPath, realPath, relativeInside, toPosix } from "./real-path";
import type { FeatureUnification, GraphSettings, ProjectSettings } from "./settings";
import { discoveryReports, indexPackages, reportMembers } from "./workspace-index";

export interface HakariSetup {
  configFile: string;
  hackManifest: string;
  hackPackage: string;
  platforms: string[];
}

export interface WorkspaceStrategy {
  featureUnification: FeatureUnification;
  hakari?: HakariSetup;
  warnings: string[];
}

export const workspaceBuildStrategy: WorkspaceStrategy = {
  featureUnification: "workspace-build",
  warnings: [],
};

export const hakariConfigurationFiles = [".config/hakari.toml", ".guppy/hakari.toml"];

export function hakariConfigurationFile(root: string): string | undefined {
  return hakariConfigurationFiles.find((file) => existsSync(join(root, file)));
}

// @mara implements REQ-RELEASE
// @mara implements REQ-STABLE-FEATURES
export function hackCrateName(root: string, members: readonly string[]): string | undefined {
  const found = hakariConfigurationFile(root);
  if (found === undefined) {
    return undefined;
  }
  try {
    const name = (parse(readFileSync(join(root, found), "utf8")) as Record<string, unknown>)[
      "hakari-package"
    ];
    return typeof name === "string" && members.includes(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

export function memberNames(workspace: CargoWorkspace): string[] {
  return workspaceMembers(workspace).map((member) => member.name);
}

export interface StrategyContext {
  discovery: CargoDiscovery;
  env?: NodeJS.ProcessEnv;
  host?: (workspaceRoot: string) => string | undefined;
  tableTriples?: readonly string[];
}

// Evaluates Hakari safety checks in fixed order; any failure falls back to `workspace-build`
// with a warning naming the workspace, failed check, and first offending item.
// @mara implements ADR-WORKSPACE-FEATURES
export function workspaceStrategy(
  workspace: CargoWorkspace,
  setting: FeatureUnification | undefined,
  context: StrategyContext,
): WorkspaceStrategy {
  if (setting === "cargo" || setting === "workspace-build") {
    return { featureUnification: setting, warnings: [] };
  }
  const fail = (check: string, detail: string) => fallback(workspace, check, detail);
  const root = workspace.report.workspace_root;
  const found = hakariConfigurationFile(root);
  if (found === undefined) {
    return setting === "hakari"
      ? fail(
          "it has no configuration of cargo-hakari",
          `featureUnification is "hakari", but neither .config/hakari.toml nor .guppy/hakari.toml exists in its root. Create one with \`cargo hakari init\`, fill in platforms and run \`cargo hakari generate\` and \`cargo hakari manage-deps\``,
        )
      : workspaceBuildStrategy;
  }
  const repositoryRoot = context.discovery.workspaceRoot;
  const configFile = toPosix(relative(repositoryRoot, join(root, found)));
  let config: Record<string, unknown>;
  try {
    config = parse(readFileSync(join(root, found), "utf8")) as Record<string, unknown>;
  } catch (error) {
    return fail(
      "its configuration of cargo-hakari cannot be read",
      `${configFile} is no valid TOML (${messageOf(error).split("\n")[0]}). Correct it`,
    );
  }
  const members = workspaceMembers(workspace);
  const hackName = config["hakari-package"];
  const hack =
    typeof hackName === "string" ? members.find((member) => member.name === hackName) : undefined;
  if (hack === undefined) {
    return fail(
      "its configuration of cargo-hakari names no member as the hack crate",
      typeof hackName === "string"
        ? `hakari-package in ${configFile} is "${hackName}", which is no member of ${describeWorkspaces([workspace.root])}. Name the hack crate there, or run \`cargo hakari init\``
        : `${configFile} has no hakari-package. Name the hack crate there, as \`cargo hakari init\` writes it`,
    );
  }
  const platforms = config.platforms ?? [];
  let host: string | undefined;
  const checks: [string, () => string | undefined][] = [
    ["a member asks a feature of another member", () => memberCheck(members, repositoryRoot)],
    [
      "a member can build without the hack crate",
      () => optionalHackDependency(members, hack, repositoryRoot),
    ],
    [
      "platforms in its configuration of cargo-hakari is no list of triples",
      () =>
        Array.isArray(platforms) && platforms.every((entry) => typeof entry === "string")
          ? undefined
          : `platforms in ${configFile} is ${JSON.stringify(platforms)}. Write it as a list of target triples that holds the host's, such as platforms = ["x86_64-unknown-linux-gnu"], and run \`cargo hakari generate\``,
    ],
    [
      "the host's triple is unknown",
      () => {
        host = (context.host ?? ((folder) => hostTriple(folder, context.env ?? process.env)))(root);
        return host === undefined
          ? `\`rustc -vV\` in the workspace root names no host triple, so @convesoft/nx-rust cannot tell whether platforms in ${configFile} lists it. Make sure that rustc runs there`
          : undefined;
      },
    ],
    [
      "platforms does not list the host's triple",
      () =>
        (platforms as string[]).includes(host as string)
          ? undefined
          : `platforms in ${configFile} ${(platforms as string[]).length === 0 ? "is empty" : `lists ${(platforms as string[]).join(", ")}`} and not the host's triple ${host}, so the hack crate does not unify the features of the dependencies that cargo compiles for the host. Add "${host}" to platforms and run \`cargo hakari generate\``,
    ],
    [
      "a crate outside the workspace may reach a member",
      () => {
        const outside = outsideCheck(workspace, context.discovery);
        return outside === undefined
          ? undefined
          : `${outside}, and cargo-hakari leaves such a crate out of the hack crate, so what it asks of the member and of third-party crates would follow the crates that a command selects`;
      },
    ],
    [
      "its configuration of cargo-hakari has a setting that @convesoft/nx-rust does not accept",
      () => configurationCheck(config, configFile),
    ],
  ];
  for (const [check, run] of checks) {
    const detail = run();
    if (detail !== undefined) {
      return fail(check, detail);
    }
  }
  const known = [
    ...(workspace.triples?.kind === "triples" ? workspace.triples.triples : []),
    ...(context.tableTriples ?? []),
  ];
  const unlisted = [...new Set(known)].filter(
    (triple) => triple !== host && !(platforms as string[]).includes(triple),
  );
  return {
    featureUnification: "hakari",
    hakari: {
      configFile,
      hackManifest: toPosix(relative(repositoryRoot, hack.manifest_path)),
      hackPackage: hack.name,
      platforms: [...(platforms as string[])],
    },
    warnings: unlisted.map(
      (triple) =>
        `nx-rust: ${describeWorkspaces([workspace.root])} builds for the triple ${triple}, which platforms in ${configFile} does not list, so the hack crate does not unify the features that cargo compiles for it: the tasks for ${triple} run one crate per cargo command. Add "${triple}" to platforms and run \`cargo hakari generate\` to let them share commands.`,
    ),
  };
}

// `cargo hakari manage-deps` catches missing dependencies, but accepts optional/target-specific ones.
function optionalHackDependency(
  members: readonly CargoPackage[],
  hack: CargoPackage,
  repositoryRoot: string,
): string | undefined {
  const hackFolder = realPath(dirname(hack.manifest_path));
  for (const member of members) {
    if (member === hack) {
      continue;
    }
    const declarations = member.dependencies.filter(
      (dep) =>
        dep.name === hack.name && dep.path !== undefined && realPath(dep.path) === hackFolder,
    );
    if (
      declarations.length > 0 &&
      !declarations.some(
        (dep) => dep.kind === null && dep.optional === false && dep.target === null,
      )
    ) {
      const manifest = toPosix(relative(repositoryRoot, member.manifest_path));
      return `the member ${member.name} in ${manifest} does not always depend on ${hack.name}. Declare ${hack.name} in [dependencies] without optional = true or a target condition`;
    }
  }
  return undefined;
}

export function workspaceStrategies(
  discovery: CargoDiscovery,
  settings: GraphSettings,
  context: Omit<StrategyContext, "discovery" | "tableTriples"> = {},
): Map<string, WorkspaceStrategy> {
  const strategies = new Map<string, WorkspaceStrategy>();
  for (const workspace of discovery.workspaces) {
    const isVirtual =
      workspace.rootManifestHanded &&
      !workspace.report.packages.some(
        (pkg) => pkg.manifest_path === join(workspace.report.workspace_root, "Cargo.toml"),
      );
    const projects = [
      ...workspace.members.map((pkg) => settings.crate(pkg)),
      ...(isVirtual ? [settings.workspaceProject(workspace)] : []),
    ];
    strategies.set(
      workspace.root,
      workspaceStrategy(workspace, settings.workspace(workspace).featureUnification, {
        ...context,
        discovery,
        tableTriples: tableTriples(projects),
      }),
    );
  }
  return strategies;
}

function tableTriples(projects: readonly ProjectSettings[]): string[] {
  const triples = new Set<string>();
  const add = (options: unknown) => {
    const triple = (options as { targetTriple?: unknown } | null | undefined)?.targetTriple;
    if (
      typeof triple === "string" &&
      triple !== "" &&
      triple !== "host-tuple" &&
      !triple.endsWith(".json")
    ) {
      triples.add(triple);
    }
  };
  for (const project of projects) {
    for (const { target } of project.targets) {
      add(target.options);
      Object.values(target.configurations ?? {}).forEach(add);
    }
  }
  return [...triples].sort();
}

function fallback(workspace: CargoWorkspace, check: string, detail: string): WorkspaceStrategy {
  return {
    featureUnification: "workspace-build",
    warnings: [
      `nx-rust: ${describeWorkspaces([workspace.root])} uses the feature strategy workspace-build in place of hakari, because ${check}: ${detail}. Until then its groups build the whole workspace, and a change to Cargo.lock runs every crate of it again. If that is how the workspace is meant to build, set featureUnification = "workspace-build" in [workspace.metadata.nx] of ${workspace.rootManifest}, which ends this warning.`,
    ],
  };
}

function workspaceMembers(workspace: CargoWorkspace): CargoPackage[] {
  return reportMembers(workspace.report).sort((a, b) =>
    compareText(a.manifest_path, b.manifest_path),
  );
}

type FeatureDependency = CargoDependency & {
  features?: string[];
  uses_default_features?: boolean;
};

export function memberCheck(
  members: readonly CargoPackage[],
  repositoryRoot: string,
): string | undefined {
  const real = memoizedRealPath();
  const byFolder = new Map(members.map((member) => [real(dirname(member.manifest_path)), member]));
  for (const member of members) {
    const manifest = toPosix(relative(repositoryRoot, member.manifest_path));
    const own = real(dirname(member.manifest_path));
    const named = new Map<string, CargoPackage>();
    for (const dependency of member.dependencies as FeatureDependency[]) {
      const folder = dependency.path === undefined ? undefined : real(dependency.path);
      const target = folder === undefined ? undefined : byFolder.get(folder);
      if (target === undefined) {
        continue;
      }
      const kind = dependency.kind === null ? "dependency" : `${dependency.kind}-dependency`;
      const where = dependency.target ? ` under [target.'${dependency.target}']` : "";
      const features = dependency.features ?? [];
      if (folder === own) {
        if (features.length > 0) {
          return `${manifest} has a dev-dependency on its own crate ${member.name}${where} with the features ${features.join(", ")}, which cargo then turns on for every crate of a command that links it. Remove the features there`;
        }
        continue;
      }
      named.set(dependency.rename ?? dependency.name, target);
      if (features.length > 0) {
        return `${manifest} asks the member ${target.name} for the features ${features.join(", ")} in a ${kind}${where}, so ${target.name} compiles with other features depending on what else a command selects. Turn those features on in ${target.name}'s own default features, or set featureUnification = "workspace-build"`;
      }
      if (dependency.uses_default_features === false && target.features?.default !== undefined) {
        return `${manifest} turns off the default features of the member ${target.name} in a ${kind}${where}, while ${target.name} declares a default feature, so ${target.name} compiles with the feature default or without it depending on what else a command selects. Remove default-features = false there`;
      }
    }
    for (const [feature, entries] of Object.entries(member.features ?? {})) {
      for (const entry of entries) {
        const match = /^([^/?]+)\??\/(.+)$/.exec(entry);
        const target = match === null ? undefined : named.get(match[1]);
        if (target !== undefined) {
          return `the feature ${feature} of ${manifest} turns on "${entry}", a feature of the member ${target.name}, so ${target.name} compiles with other features depending on what else a command selects. Turn it on in ${target.name} itself, or set featureUnification = "workspace-build"`;
        }
      }
    }
  }
  return undefined;
}

export function outsideCheck(
  workspace: CargoWorkspace,
  discovery: CargoDiscovery,
): string | undefined {
  const { packages: reports, real, folderOf } = indexPackages(discoveryReports(discovery));
  const realRoot = real(discovery.workspaceRoot);
  const shown = (folder: string) => {
    const inside = relativeInside(realRoot, folder);
    return inside === undefined ? folder : toPosix(inside) || ".";
  };
  const members = workspaceMembers(workspace);
  const memberFolders = new Map(members.map((member) => [folderOf(member), member]));
  const failures: { key: string; message: string }[] = [];
  const queue: string[] = [];
  for (const member of members) {
    for (const dep of member.dependencies) {
      if (dep.path !== undefined) {
        const folder = real(dep.path);
        if (!memberFolders.has(folder)) {
          queue.push(folder);
        }
      }
    }
  }
  for (const redirection of workspace.redirections) {
    const candidates =
      redirection.table === "paths"
        ? (workspace.pathsCrates?.get(redirection.folder) ?? [])
        : [redirection.folder];
    for (const candidate of candidates) {
      const folder = real(candidate);
      const member = memberFolders.get(folder);
      if (member !== undefined) {
        const entry =
          redirection.table === "paths"
            ? `the paths entry for ${shown(real(redirection.folder))}`
            : `the [${redirection.table}${redirection.key === undefined ? "" : `.${redirection.key}`}] entry`;
        failures.push({
          key: member.manifest_path,
          message: `${entry} in ${shown(redirection.file)} redirects to the member ${member.name}, so any registry or git crate that depends on ${member.name} depends on the member, which only Cargo.lock shows`,
        });
      } else {
        queue.push(folder);
      }
    }
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const folder = queue.shift() as string;
    if (visited.has(folder) || memberFolders.has(folder)) {
      continue;
    }
    visited.add(folder);
    const pkg = reports.get(folder);
    const checksum = existsSync(join(folder, ".cargo-checksum.json"));
    if (pkg === undefined || checksum) {
      const detail = checksum
        ? ", whose folder holds .cargo-checksum.json"
        : discovery.unreportedPathDependencies.has(folder)
          ? ", which cargo refused to report"
          : "";
      failures.push({
        key: join(folder, "Cargo.toml"),
        message: `@convesoft/nx-rust has no report of the crate in ${shown(folder)} outside the workspace${detail}, so it cannot tell whether that crate depends on a member`,
      });
      continue;
    }
    for (const dep of pkg.dependencies) {
      if (dep.path === undefined || dep.kind === "dev") {
        continue;
      }
      const target = real(dep.path);
      const member = memberFolders.get(target);
      if (member !== undefined) {
        failures.push({
          key: pkg.manifest_path,
          message: `the crate ${pkg.name} in ${shown(folder)}, outside the workspace, depends on the member ${member.name} through a ${dep.kind === "build" ? "build" : "normal"} dependency`,
        });
      } else {
        queue.push(target);
      }
    }
  }
  failures.sort((a, b) => compareText(a.key, b.key));
  return failures[0]?.message;
}

const oneOf = (values: readonly unknown[]) => (value: unknown) => values.includes(value);
const acceptedValues: Readonly<Record<string, (value: unknown) => boolean>> = {
  "hakari-package": (value) => typeof value === "string",
  platforms: Array.isArray,
  resolver: oneOf(["1", "2", "3"]),
  "unify-target-host": oneOf(["auto", "none", "unify-if-both", "replicate-target-on-host"]),
  "dep-format-version": oneOf(["1", "2", "3", "4"]),
  "exact-versions": (value) => typeof value === "boolean",
  "output-single-feature": (value) => typeof value === "boolean",
  "workspace-hack-line-style": oneOf(["full", "workspace-dotted"]),
  "traversal-excludes": isEmpty,
  "final-excludes": isEmpty,
  registries: isEmpty,
};
const rejectedReasons: Readonly<Record<string, string>> = {
  "traversal-excludes": ", which leaves crates out of the hack crate's unification",
  "final-excludes": ", which leaves crates out of the hack crate's unification",
  "workspace-hack-line-style":
    ", with which the members' dependency on the hack crate names no path",
  registries: ", which @convesoft/nx-rust has not tried",
};

export function configurationCheck(
  config: Record<string, unknown>,
  configFile: string,
): string | undefined {
  for (const [key, value] of Object.entries(config)) {
    const accepts = acceptedValues[key];
    if (accepts === undefined) {
      return `${configFile} sets ${key} = ${JSON.stringify(value)}, a setting that @convesoft/nx-rust does not know to leave nothing to the crates that a command selects. Remove it, or set featureUnification = "workspace-build"`;
    }
    if (!accepts(value)) {
      const why =
        rejectedReasons[key] ??
        ", a value that @convesoft/nx-rust does not know to leave nothing to the crates that a command selects";
      return `${configFile} sets ${key} = ${JSON.stringify(value)}${why}. Remove it or change it, or set featureUnification = "workspace-build"`;
    }
  }
  return undefined;
}

function isEmpty(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return isRecord(value) && !(value instanceof Date) && Object.values(value).every(isEmpty);
}
