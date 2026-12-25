import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { compareText, formatList, messageOf } from "../common";
import { CargoMetadata, CargoPackage } from "../cargo/metadata";
import { ConfiguredTools, configuredTools } from "../cargo/configured-tools";
import { cratesBelowPathsFolder } from "../cargo/paths-crates";
import { ConfigFile, readRedirections, Redirection } from "../cargo/redirections";
import { configuredTriples, PickedTriples, pickedTriples } from "../cargo/target-triples";
import { CargoError } from "../cargo/run-cargo";
import { UnsupportedCargoError } from "../compatibility/cargo-version";
import { plainLine } from "../executors/cargo-output";
import { shellQuote } from "./artifact-kinds";
import { configuredClippyFolders } from "./clippy-input";
import { ComputationReports, crossesCargoHome } from "./computation-reports";
import { collectLinkedFiles, type LinkedFile } from "./linked-files";
import { memoizedRealPath, realPath, relativeInside } from "./real-path";
import { reachesExternal } from "./redirected-uses";
import {
  collectClippyConfiguration,
  type LinkedToolConfig,
  collectRustfmtConfiguration,
} from "./tool-config";
import { filesNxSees } from "./visibility";
import { indexPackages, reportMembers, walkPathFolders } from "./workspace-index";

export interface ReportedWorkspace {
  root: string;
  report: CargoMetadata;
}

export interface CargoWorkspace {
  root: string;
  rootManifest: string;
  rootManifestHanded: boolean;
  report: CargoMetadata;
  members: CargoPackage[];
  redirections: Redirection[];
  pathsCrates?: ReadonlyMap<string, readonly string[]>;
  triples: PickedTriples;
  configuredTriples: PickedTriples;
  configuredTools: ConfiguredTools;
  configIncludes: string[];
  configFiles: ConfigFile[];
  warnings: string[];
  configurationWarnings: string[];
  formattingWarnings: Map<string, string>;
  lintWarnings: Map<string, { always: string[]; allTargets: string[] }>;
  linkedToolConfigs: Map<string, LinkedToolConfig[]>;
  linkedFiles?: LinkedFile[];
  clippyFolders?: string[];
}

export interface PathDependencyReport {
  manifest: string;
  report: CargoMetadata;
}

type PathScope = "path" | "workspace";

export interface CargoDiscovery {
  workspaceRoot: string;
  workspaces: CargoWorkspace[];
  pathDependencyReports: PathDependencyReport[];
  warnings: string[];
  unreportedPathDependencies: Map<string, { scope: PathScope; message: string }>;
}

const buildTables = [
  "build",
  "target",
  "host",
  "profile",
  "env",
  "patch",
  "source",
  "paths",
  "unstable",
  "doc",
];

// @mara implements REQ-MULTI-WORKSPACE
// @mara implements REQ-SKIP-CRATES
export async function discoverWorkspaces(
  manifests: readonly string[],
  workspaceRoot: string,
  reports: ComputationReports = new ComputationReports(),
): Promise<CargoDiscovery> {
  const handed = new Set(manifests);
  const workspaces: CargoWorkspace[] = [];
  const warnings: string[] = [];
  for await (const { report, rootManifest, memberPackages } of claimWorkspaces(
    manifests,
    workspaceRoot,
    reports,
  )) {
    const found = await readRedirections(report.workspace_root);
    warnings.push(...found.warnings);
    workspaces.push({
      root: relative(workspaceRoot, report.workspace_root) || ".",
      rootManifest,
      rootManifestHanded: handed.has(rootManifest),
      report,
      members: memberPackages.sort((a, b) => compareText(a.manifest_path, b.manifest_path)),
      redirections: found.redirections,
      triples: pickedTriples(report.workspace_root, process.env),
      configuredTriples: configuredTriples(report.workspace_root, process.env),
      configuredTools: configuredTools(report.workspace_root, process.env),
      clippyFolders: configuredClippyFolders(report.workspace_root, process.env),
      configIncludes: found.includedFiles,
      configFiles: found.configFiles,
      warnings: [...new Set(found.warnings)],
      configurationWarnings: [],
      formattingWarnings: new Map(),
      lintWarnings: new Map(),
      linkedToolConfigs: new Map(),
    });
  }
  const unreportedPathDependencies: CargoDiscovery["unreportedPathDependencies"] = new Map();
  const pathsFolders = pathsFolderCrates(workspaces);
  const { pathDependencyReports, candidates, packages } = await readPathDependencies(
    workspaces,
    workspaceRoot,
    reports,
    warnings,
    unreportedPathDependencies,
    pathsFolders,
  );
  for (const workspace of workspaces) {
    const paths = workspace.redirections.filter((redirection) => redirection.table === "paths");
    if (paths.length > 0) {
      workspace.pathsCrates = new Map(
        paths.map(({ folder }) => [folder, candidates.get(realPath(folder)) ?? []]),
      );
    }
  }
  await collectLinkedFiles(workspaces, workspaceRoot);
  warnings.push(
    ...(await unhashedConfigurationWarnings(workspaces, workspaceRoot)),
    ...(await collectClippyConfiguration(workspaces, workspaceRoot, packages)),
    ...(await collectRustfmtConfiguration(workspaces, workspaceRoot)),
  );
  return {
    workspaceRoot,
    workspaces,
    pathDependencyReports,
    warnings: [...new Set(warnings)],
    unreportedPathDependencies,
  };
}

export async function discoverReportedWorkspaces(
  manifests: readonly string[],
  workspaceRoot: string,
  reports: ComputationReports = new ComputationReports(),
  options: { ignoreErrors?: boolean } = {},
): Promise<ReportedWorkspace[]> {
  const workspaces: ReportedWorkspace[] = [];
  const seenRoots = new Set<string>();
  for await (const { report } of claimWorkspaces(
    manifests,
    workspaceRoot,
    reports,
    options.ignoreErrors,
  )) {
    const root = relative(workspaceRoot, report.workspace_root) || ".";
    if (!seenRoots.has(root)) {
      seenRoots.add(root);
      workspaces.push({ root, report });
    }
  }
  return workspaces;
}

async function* claimWorkspaces(
  manifests: readonly string[],
  workspaceRoot: string,
  reports: ComputationReports,
  ignoreErrors = false,
): AsyncGenerator<{ report: CargoMetadata; rootManifest: string; memberPackages: CargoPackage[] }> {
  const claimed = new Set<string>();
  const handed = new Set(manifests);
  const readable = manifests
    .filter((manifest) => !isDirectorySourcePackage(join(workspaceRoot, manifest)))
    .sort((a, b) => a.split("/").length - b.split("/").length || compareText(a, b));
  for (const manifest of readable) {
    if (claimed.has(manifest)) {
      continue;
    }
    let report: CargoMetadata;
    let memberPackages: CargoPackage[];
    try {
      report = await readWorkspace(manifest, workspaceRoot, reports);
      memberPackages = await claimedMembers(report, handed, workspaceRoot, reports);
    } catch (error) {
      if (ignoreErrors) {
        continue;
      }
      throw error;
    }
    const rootManifest = relative(workspaceRoot, join(report.workspace_root, "Cargo.toml"));
    claimed.add(manifest);
    claimed.add(rootManifest);
    memberPackages.forEach((pkg) => claimed.add(relative(workspaceRoot, pkg.manifest_path)));
    yield { report, rootManifest, memberPackages };
  }
}

// Keep the full report for workspace-wide tasks. A listed crate gets its
// own project in the workspace Cargo picks from the crate's folder.
export async function claimedMembers(
  report: CargoMetadata,
  handed: ReadonlySet<string>,
  workspaceRoot: string,
  reports: ComputationReports,
): Promise<CargoPackage[]> {
  const claimed: CargoPackage[] = [];
  for (const pkg of reportMembers(report)) {
    const manifest = relative(workspaceRoot, pkg.manifest_path);
    if (!handed.has(manifest)) {
      continue;
    }
    const cwd = dirname(pkg.manifest_path);
    if (
      crossesCargoHome(report, pkg.manifest_path, cwd) &&
      !isDirectorySourcePackage(pkg.manifest_path)
    ) {
      const root = await requestWorkspace(manifest, workspaceRoot, cwd, () =>
        reports.locateRoot(pkg.manifest_path, cwd),
      );
      if (root !== report.workspace_root) {
        continue;
      }
    }
    claimed.push(pkg);
  }
  return claimed;
}

// @mara implements REQ-DIAGNOSTICS
async function unhashedConfigurationWarnings(
  workspaces: CargoWorkspace[],
  workspaceRoot: string,
): Promise<string[]> {
  const byFile = new Map<
    string,
    { concerned: CargoWorkspace[]; tables: Set<string>; redirects: Set<string> }
  >();
  const entry = (file: string, workspace: CargoWorkspace) => {
    const found = byFile.get(file) ?? { concerned: [], tables: new Set(), redirects: new Set() };
    if (!found.concerned.includes(workspace)) {
      found.concerned.push(workspace);
    }
    byFile.set(file, found);
    return found;
  };
  for (const workspace of workspaces) {
    for (const { file, keys } of workspace.configFiles) {
      const counted = keys.filter((key) => buildTables.includes(key));
      if (counted.length > 0) {
        counted.forEach((key) => entry(file, workspace).tables.add(key));
      }
    }
    workspace.redirections.forEach(({ file, table }) =>
      entry(file, workspace).redirects.add(table),
    );
  }
  const inside = [...byFile.keys()]
    .map((file) => relativeInside(workspaceRoot, file))
    .filter((file): file is string => file !== undefined);
  const seen = await filesNxSees(workspaceRoot, inside);
  const messages: string[] = [];
  const tableList = (tables: string[]) =>
    formatList(tables.map((table) => (table === "paths" ? table : `[${table}]`)));
  for (const [file, { concerned, tables, redirects }] of byFile) {
    const rel = relativeInside(workspaceRoot, file);
    const outside = rel === undefined;
    if (!outside && seen.has(rel)) {
      continue;
    }
    const shown = rel ?? file;
    const subject = describeWorkspaces(concerned.map((workspace) => workspace.root));
    const through = tableList(["patch", "replace", "paths"].filter((t) => redirects.has(t)));
    const graph = `with the Nx daemon, the graph keeps these edges until a file that Nx reads changes or the daemon restarts (\`nx reset\`)`;
    const guide = 'see "Cargo configuration that Nx does not hash" in the nx-rust caching guide';
    const message = (
      tables.size === 0
        ? [
            `nx-rust: ${shown} redirects dependencies of ${subject} through ${through}, so nx-rust gives the crates that may use the redirected crates edges to them.`,
            outside
              ? `The file lies outside the repository, so Nx does not see when it changes: ${graph}.`
              : `An ignore rule, such as one in .gitignore or .nxignore, leaves the file out of the files that Nx reads, so Nx does not see when it changes: ${graph}.`,
            outside
              ? "To let Nx follow the redirections, move them into the root Cargo.toml of the workspace that needs them or into a .cargo/config.toml inside the repository."
              : "To let Nx follow the redirections, stop ignoring the file, or run `nx reset` after each change to it.",
          ]
        : [
            `nx-rust: ${shown} sets ${tableList(buildTables.filter((t) => tables.has(t)))} for ${subject}, but ${outside ? "lies outside the repository" : "an ignore rule leaves it out of the files that Nx reads"}, so Nx does not hash it, and a result cached before a change to it can be restored afterwards.`,
            ...(redirects.size === 0
              ? []
              : [
                  `It redirects dependencies through ${through}; with the Nx daemon, the graph's edges follow a change to it only once Nx creates the graph again.`,
                ]),
            `${outside ? "Run" : "Stop ignoring it to have Nx hash it, or run"} \`nx reset\` after each change to it; --skip-nx-cache covers only the command it is given to (${guide}).`,
          ]
    ).join("\n");
    for (const workspace of concerned) {
      if (!workspace.configurationWarnings.includes(message)) {
        workspace.configurationWarnings.push(message);
      }
    }
    messages.push(message);
  }
  return messages;
}

export function describeWorkspaces(folders: string[]): string {
  const named = folders.map((folder) => (folder === "." ? "the repository root" : folder));
  if (named.length === 1) {
    return folders[0] === "."
      ? "the Cargo workspace at the repository root"
      : `the Cargo workspace in ${named[0]}`;
  }
  return `the Cargo workspaces in ${formatList(named)}`;
}

// @mara implements REQ-DEPENDENCY-EDGES
function pathsFolderCrates(workspaces: CargoWorkspace[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const workspace of workspaces) {
    for (const redirection of workspace.redirections) {
      const real = realPath(redirection.folder);
      if (redirection.table === "paths" && !found.has(real)) {
        found.set(real, cratesBelowPathsFolder(real));
      }
    }
  }
  return found;
}

// @mara implements REQ-CROSS-WORKSPACE-DEPS
// @mara implements REQ-DIAGNOSTICS
async function readPathDependencies(
  workspaces: CargoWorkspace[],
  workspaceRoot: string,
  reports: ComputationReports,
  warnings: string[],
  unreported: CargoDiscovery["unreportedPathDependencies"],
  pathsFolders: ReadonlyMap<string, readonly string[]>,
): Promise<{
  pathDependencyReports: PathDependencyReport[];
  candidates: Map<string, string[]>;
  packages: ReadonlyMap<string, CargoPackage>;
}> {
  const real = memoizedRealPath();
  const index = indexPackages(
    workspaces.map((workspace) => workspace.report),
    real,
  );
  const { packages: known, folderOf } = index;
  const withProject = new Set(workspaces.flatMap((w) => w.members.map(folderOf)));
  const workspaceRoots = new Set(workspaces.map((w) => real(w.report.workspace_root)));
  const pathDependencyReports: PathDependencyReport[] = [];
  const noCrate = new Set<string>();
  const visited = new Set<string>();
  const failures = new Map<string, { message: string; workspaces: Set<CargoWorkspace> }>();
  const queue: { pkg: CargoPackage; cwd: string }[] = [];

  const reach = async (
    manifest: string,
    cwd: string,
    subject: () => string,
    via: PathScope | "redirection",
  ) => {
    const folder = real(dirname(manifest));
    if (
      withProject.has(folder) ||
      visited.has(folder) ||
      (via === "redirection" && failures.has(folder))
    ) {
      return;
    }
    visited.add(folder);
    if (!known.has(folder)) {
      if (workspaceRoots.has(folder)) {
        noCrate.add(folder);
        return;
      }
      if (isDirectorySourcePackage(manifest)) {
        return;
      }
      const report = await readPathDependency(
        manifest,
        subject(),
        cwd,
        workspaceRoot,
        reports,
        via,
      );
      if (typeof report === "string") {
        if (via === "redirection") {
          // A failed redirection says nothing about a later path's error or cache policy.
          visited.delete(folder);
        } else {
          unreported.set(folder, { scope: via, message: report });
        }
        if (via !== "workspace") {
          failures.set(folder, {
            message: report,
            workspaces: failures.get(folder)?.workspaces ?? new Set(),
          });
        }
        return;
      }
      pathDependencyReports.push({ manifest: relative(workspaceRoot, manifest), report });
      for (const pkg of report.packages) {
        const pkgFolder = folderOf(pkg);
        if (!known.has(pkgFolder)) {
          known.set(pkgFolder, pkg);
        }
      }
    }
    const pkg = known.get(folder);
    if (pkg) {
      queue.push({ pkg, cwd });
    } else {
      noCrate.add(folder);
    }
  };

  const drain = async (via: PathScope) => {
    while (queue.length > 0) {
      const { pkg: dependent, cwd } = queue.shift() as { pkg: CargoPackage; cwd: string };
      for (const dependency of dependent.dependencies) {
        if (typeof dependency.path === "string") {
          await reach(
            join(dependency.path, "Cargo.toml"),
            cwd,
            () =>
              `a path dependency of ${displayPath(workspaceRoot, dependent.manifest_path)} that has no project of its own`,
            via,
          );
        }
      }
    }
  };

  const followRedirections = async (workspace: CargoWorkspace, scope: PathScope) => {
    for (const { table, folder, file } of workspace.redirections) {
      const manifests =
        table === "paths"
          ? (pathsFolders.get(real(folder)) ?? []).map((crate) => join(crate, "Cargo.toml"))
          : [join(folder, "Cargo.toml")];
      for (const manifest of manifests.filter((m) => existsSync(m))) {
        await reach(
          manifest,
          workspace.report.workspace_root,
          () =>
            `a crate that ${displayPath(workspaceRoot, file)} redirects dependencies of the Cargo workspace in ${workspace.root} to, which has no project of its own`,
          "redirection",
        );
        failures.get(real(dirname(manifest)))?.workspaces.add(workspace);
        await drain(scope);
      }
    }
  };

  // Finish every project's paths first, including paths through hidden members and redirections.
  // A workspace-only lookup must never mask a project's metadata error.
  for (const workspace of workspaces) {
    workspace.members.forEach((pkg) => queue.push({ pkg, cwd: workspace.report.workspace_root }));
  }
  await drain("path");
  const workspaceOnly: CargoWorkspace[] = [];
  for (const workspace of workspaces) {
    if (workspace.redirections.length === 0) {
      continue;
    }
    if (workspace.members.some((member) => reachesExternal(member, index))) {
      await followRedirections(workspace, "path");
    } else {
      workspaceOnly.push(workspace);
    }
  }
  for (const workspace of workspaces) {
    for (const pkg of workspace.report.packages) {
      const folder = folderOf(pkg);
      if (!withProject.has(folder) && !visited.has(folder)) {
        visited.add(folder);
        queue.push({ pkg, cwd: workspace.report.workspace_root });
      }
    }
  }
  await drain("workspace");
  for (const workspace of workspaceOnly) {
    await followRedirections(workspace, "workspace");
  }
  for (const [folder, { message, workspaces }] of failures) {
    // The workspace warning already explains why the affected targets run uncached.
    if (unreported.get(folder)?.scope === "workspace") {
      continue;
    }
    warnings.push(message);
    for (const workspace of workspaces) {
      workspace.warnings.push(message);
    }
  }
  // Cargo considers every transitive path dependency (including dev) as a `paths` candidate.
  const candidates = new Map(
    [...pathsFolders].map(([folder, found]) => [
      folder,
      walkPathFolders(found, known, real).filter((crate) => !noCrate.has(crate)),
    ]),
  );
  return { pathDependencyReports, candidates, packages: known };
}

function isDirectorySourcePackage(manifest: string): boolean {
  return existsSync(join(dirname(manifest), ".cargo-checksum.json"));
}

// Re-requests from the workspace root when the initial manifest was not there,
// so Cargo picks up the root's config, relative CARGO_TARGET_DIR, and rustup toolchain.
async function readWorkspace(
  manifest: string,
  workspaceRoot: string,
  reports: ComputationReports,
): Promise<CargoMetadata> {
  const path = join(workspaceRoot, manifest);
  const found = await requestWorkspace(manifest, workspaceRoot, dirname(path), () =>
    reports.request(path, dirname(path)),
  );
  if (reports.fromRoot(found)) {
    return found;
  }
  const root = found.workspace_root;
  return requestWorkspace(manifest, workspaceRoot, root, () =>
    reports.requestFromRoot(join(root, "Cargo.toml")),
  );
}

async function requestWorkspace<T>(
  manifest: string,
  workspaceRoot: string,
  cwd: string,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const folder = displayPath(workspaceRoot, cwd) || "the repository root";
    throw new Error(
      failureMessage(error, `the Cargo workspace of ${manifest}`, [
        `Fix what cargo reports, so that \`cargo metadata --no-deps\` succeeds in ${folder}.`,
        `If Nx should not read this manifest, add its path to "exclude" on the @convesoft/nx-rust entry in nx.json.`,
      ]),
    );
  }
}

// Cargo 1.91+ rejects these on direct `cargo metadata` calls even though it builds
// the crate as a dependency. Only match top-level `error:` lines below so
// secondary causes of genuine manifest errors stay fatal.
function isUnreportedPathDependency(
  error: CargoError,
  manifest: string,
  scope: PathScope,
): boolean {
  const stderr = plainLine(error.stderr);
  if (stderr.includes("current package believes it's in a workspace when it's not")) {
    return true;
  }
  // Cargo can print a TOML error before the workspace member error.
  if (
    scope === "workspace" &&
    /^error: (?:failed to load manifest for workspace member |two packages named `[^`]+` in this workspace:)/m.test(
      stderr,
    )
  ) {
    return true;
  }
  const failure = /^error: (.*)$/m.exec(stderr)?.[1].trim() ?? "";
  if (failure.startsWith("root of a workspace inferred but wasn't a root: ")) {
    return true;
  }
  const unread = /^failed to read `(.+)`$/.exec(failure)?.[1];
  return unread !== undefined && realPath(unread) !== realPath(manifest);
}

async function readPathDependency(
  manifest: string,
  subject: string,
  cwd: string,
  workspaceRoot: string,
  reports: ComputationReports,
  via: PathScope | "redirection",
): Promise<CargoMetadata | string> {
  const shown = displayPath(workspaceRoot, manifest);
  const folder = displayPath(workspaceRoot, cwd) || "the repository root";
  try {
    return await reports.request(manifest, cwd);
  } catch (error) {
    if (
      error instanceof CargoError &&
      !error.notStarted &&
      (via === "redirection" || isUnreportedPathDependency(error, manifest, via))
    ) {
      if (via === "workspace") {
        return failureMessage(error, shown, [
          `Fix the dependency's workspace, then run \`cargo metadata --no-deps --manifest-path ${shellQuote(relative(cwd, manifest))}\` in ${folder}.`,
        ]);
      }
      const output = error.stderr.trim();
      return [
        `nx-rust: \`cargo ${error.subcommand}\` failed for ${shown}, ${subject}: ${error.message}.`,
        ...(output === "" ? [] : [output]),
        "nx-rust goes on without its report, so it does not follow the crates that this crate depends on by path: the crates that use it take only its own folder into their cache keys, and a change in a crate behind it can leave their keys unchanged.",
        `To have those crates followed, fix what cargo reports, so that \`cargo metadata --no-deps --manifest-path ${shown}\` succeeds in ${folder}, or declare their files with fileInputs in the [package.metadata.nx] or [workspace.metadata.nx] table of the crates that use it.`,
      ].join("\n");
    }
    throw new Error(
      failureMessage(error, `${shown}, ${subject}`, [
        "nx-rust reads such a manifest to find the path dependencies behind it.",
        `Fix what cargo reports, so that \`cargo metadata --no-deps --manifest-path ${shown}\` succeeds in ${folder}.`,
      ]),
    );
  }
}

function failureMessage(error: unknown, subject: string, fixes: string[]): string {
  if (error instanceof UnsupportedCargoError) {
    return error.messageFor(subject);
  }
  if (error instanceof CargoError && error.notStarted) {
    return [
      `nx-rust could not read ${subject}: ${error.message}.`,
      "nx-rust asks cargo for the crates whenever Nx creates the project graph, so every machine that runs nx in this repository needs cargo.",
      "Install a Rust toolchain or put cargo on PATH, then run the command again.",
    ].join("\n");
  }
  if (error instanceof CargoError) {
    const output = error.stderr.trim();
    return [
      `\`cargo ${error.subcommand}\` failed for ${subject}: ${error.message}.`,
      ...(output === "" ? [] : [output]),
      ...fixes,
    ].join("\n");
  }
  return [
    `\`cargo metadata\` printed no report that nx-rust can read for ${subject}: ${messageOf(error)}.`,
    "Check that the cargo on PATH is Cargo 1.91 or later.",
  ].join("\n");
}

function displayPath(workspaceRoot: string, path: string): string {
  return relativeInside(workspaceRoot, path) ?? path;
}
