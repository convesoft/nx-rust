import type { ProjectGraph } from "@nx/devkit";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import type { CargoDependency, CargoMetadata } from "../cargo/metadata";
import { PackageSpecReportError, workspaceReport } from "../cargo/package-specs";
import { configFiles } from "../cargo/redirections";
import { isRecord } from "../common";
import { UnsupportedCargoError } from "../compatibility/cargo-version";
import { cargoMetadataOf } from "../graph/collisions";
import { realPath } from "../graph/real-path";
import { ReleaseError } from "./manifests";

export interface ReleaseCrate {
  name: string;
  manifest: string;
  folder: string;
  version: string;
  workspace: ReleaseWorkspace;
  project?: string;
  dependencies: CargoDependency[];
}

export interface ReleaseWorkspace {
  rootManifest: string;
  crates: ReleaseCrate[];
  root: string;
  configFiles: string[];
}

export class ReleaseRepository {
  private readonly byFolder = new Map<string, ReleaseCrate>();
  private readonly byProject = new Map<string, ReleaseCrate>();

  private constructor(
    readonly root: string,
    readonly workspaces: readonly ReleaseWorkspace[],
  ) {
    for (const crate of workspaces.flatMap((workspace) => workspace.crates)) {
      this.byFolder.set(crate.folder, crate);
      if (crate.project !== undefined) {
        this.byProject.set(crate.project, crate);
      }
    }
  }

  static read(root: string, graph: ProjectGraph): ReleaseRepository {
    const projects = new Map<string, string>();
    const rootManifests = new Set<string>();
    for (const [name, node] of Object.entries(graph.nodes)) {
      const cargo = cargoMetadataOf(node.data);
      if (cargo === undefined) {
        continue;
      }
      rootManifests.add(cargo.workspaceManifest);
      if (cargo.packageName !== undefined) {
        projects.set(`${cargo.workspaceManifest}\u0000${cargo.packageName}`, name);
      }
    }
    const workspaces = [...rootManifests].sort().map((rootManifest) => {
      const workspaceRoot = dirname(join(root, rootManifest));
      const workspace: ReleaseWorkspace = {
        rootManifest,
        crates: [],
        root: realPath(workspaceRoot),
        configFiles: cargoConfigFiles(workspaceRoot),
      };
      const report = readWorkspaceReport(workspaceRoot, process.env, rootManifest, (message) => [
        `cargo metadata failed for the Cargo workspace ${rootManifest}, so nx release version cannot read its crates: ${message}.`,
        "Correct what cargo reports and run the command again.",
      ]);
      if ("failure" in report) {
        throw new ReleaseError(report.failure);
      }
      const members = new Set(report.workspace_members);
      for (const pkg of report.packages.filter((candidate) => members.has(candidate.id))) {
        workspace.crates.push({
          name: pkg.name,
          manifest: repositoryPath(root, pkg.manifest_path),
          folder: realPath(dirname(pkg.manifest_path)),
          version: pkg.version,
          workspace,
          project: projects.get(`${rootManifest}\u0000${pkg.name}`),
          dependencies: pkg.dependencies ?? [],
        });
      }
      return workspace;
    });
    return new ReleaseRepository(root, workspaces);
  }

  crateOfProject(project: string): ReleaseCrate | undefined {
    return this.byProject.get(project);
  }

  crateAt(folder: string): ReleaseCrate | undefined {
    return this.byFolder.get(realPath(folder));
  }
}

let cached: { root: string; graph: ProjectGraph; repository: ReleaseRepository } | undefined;

export function releaseRepository(root: string, graph: ProjectGraph): ReleaseRepository {
  if (cached?.root !== root || cached.graph !== graph) {
    cached = { root, graph, repository: ReleaseRepository.read(root, graph) };
  }
  return cached.repository;
}

// Cargo config files in descending precedence, including `include`d files (unreadable/invalid
// `include`d files are skipped to match graph creation).
function cargoConfigFiles(workspaceRoot: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string, included: boolean) => {
    if (seen.has(file) || !isFile(file)) {
      return;
    }
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (included) {
        return;
      }
      throw new ReleaseError(
        `nx release version cannot read ${file}, from which cargo takes [patch] entries: ${(error as Error).message}. Make it readable and run the command again.`,
      );
    }
    let table: unknown;
    try {
      table = parse(text);
    } catch (error) {
      if (included) {
        return;
      }
      throw new ReleaseError(
        `${file} is no valid TOML, so nx release version cannot read the [patch] entries that cargo takes from it: ${(error as Error).message.split("\n")[0]}. Correct the file and run the command again.`,
      );
    }
    files.push(file);
    const include = isRecord(table) ? table.include : undefined;
    for (const entry of Array.isArray(include) ? include : [include]) {
      const path = typeof entry === "string" ? entry : isRecord(entry) ? entry.path : undefined;
      if (typeof path === "string") {
        visit(resolve(dirname(file), path), true);
      }
    }
  };
  for (const [legacy, current] of configFiles(workspaceRoot, process.env)) {
    visit(isFile(legacy) ? legacy : current, false);
  }
  return files;
}

// Unsearchable .cargo directories count as absent, matching cargo 1.91 and 1.100.
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function repositoryPath(root: string, path: string): string {
  const relativePath = isAbsolute(path) ? relative(root, path) : path;
  return relativePath.split(sep).join("/");
}

export function readWorkspaceReport(
  folder: string,
  env: NodeJS.ProcessEnv,
  label: string,
  formatError: (message: string) => [string, string],
): CargoMetadata | { failure: string } {
  try {
    return workspaceReport(folder, env);
  } catch (error) {
    if (error instanceof UnsupportedCargoError) {
      return { failure: error.messageFor(label) };
    }
    if (!(error instanceof PackageSpecReportError)) {
      throw error;
    }
    const [head, tail] = formatError(error.message);
    const output = error.stderr.trim();
    return { failure: [head, ...(output === "" ? [] : [output]), tail].join("\n") };
  }
}
