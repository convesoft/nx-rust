import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import { isRecord } from "../common";
import { CargoMetadata, requestMetadata } from "../cargo/metadata";
import { runCargoForGraph } from "../cargo/run-cargo";
import { realPath } from "./real-path";

// Shares `cargo metadata` reports across plugin entries within one graph computation
// without persisting them across computations.
// @mara implements ADR-NO-METADATA-CACHE
export class ComputationReports {
  private readonly settled: { report: CargoMetadata; cwd: string }[] = [];
  private readonly inFlight = new Map<Promise<CargoMetadata>, PossibleRoots>();
  private readonly located = new Map<string, Promise<string>>();

  constructor(
    private readonly run: (
      manifest: string,
      cwd: string,
    ) => Promise<CargoMetadata> = requestMetadata,
  ) {}

  request(manifest: string, cwd: string): Promise<CargoMetadata> {
    return this.find(manifest, cwd, () => true);
  }

  // Resolve a member across Cargo home once per computation; explicit `package.workspace`
  // can still lead outside, and Cargo versions differ on relative `CARGO_HOME`.
  locateRoot(manifest: string, cwd: string): Promise<string> {
    const key = JSON.stringify([manifest, cwd]);
    let location = this.located.get(key);
    if (!location) {
      location = runCargoForGraph(
        ["locate-project", "--workspace", "--manifest-path", manifest, "--message-format", "plain"],
        cwd,
      ).then((path) => dirname(path.trimEnd()));
      this.located.set(key, location);
    }
    return location;
  }

  requestFromRoot(rootManifest: string): Promise<CargoMetadata> {
    const root = dirname(rootManifest);
    return this.find(
      rootManifest,
      root,
      (entry) => entry.report.workspace_root === root && startedInRoot(entry),
    );
  }

  fromRoot(report: CargoMetadata): boolean {
    const entry = this.settled.find((settled) => settled.report === report);
    return entry !== undefined && startedInRoot(entry);
  }

  private async find(
    manifest: string,
    cwd: string,
    reusable: (entry: { report: CargoMetadata; cwd: string }) => boolean,
  ): Promise<CargoMetadata> {
    const roots = possibleRoots(manifest);
    let located: string | undefined;
    for (;;) {
      const related = [...this.inFlight]
        .filter(([, others]) => mayShare(roots, others))
        .map(([requesting]) => requesting);
      if (related.length > 0) {
        await Promise.allSettled(related);
        continue;
      }
      const known = this.settled.find(
        (entry) =>
          (located === undefined || entry.report.workspace_root === located) &&
          covers(entry.report, manifest) &&
          reusable(entry),
      );
      if (!known) {
        break;
      }
      if (located !== undefined || !crossesCargoHome(known.report, manifest, cwd, known.cwd)) {
        return known.report;
      }
      // Another entry may start a request while Cargo locates the root; re-loop to check inFlight.
      located = await this.locateRoot(manifest, cwd);
    }
    // No await between the check above and registering inFlight, so concurrent callers see this request.
    const requesting = this.run(manifest, cwd);
    this.inFlight.set(requesting, roots);
    try {
      const report = await requesting;
      this.settled.push({ report, cwd });
      return report;
    } finally {
      this.inFlight.delete(requesting);
    }
  }
}

let current: ComputationReports | undefined;

// Nx invokes all plugin entries for one computation synchronously; clearing on
// the next microtask groups them without leaking reports into later computations.
export function computationReports(): ComputationReports {
  if (current === undefined) {
    const reports = new ComputationReports();
    current = reports;
    queueMicrotask(() => {
      if (current === reports) {
        current = undefined;
      }
    });
  }
  return current;
}

function startedInRoot({ report, cwd }: { report: CargoMetadata; cwd: string }): boolean {
  return realPath(cwd) === realPath(report.workspace_root);
}

// A parent workspace can list a member below Cargo home even though
// Cargo stops searching for the parent when it reaches that folder.
// @mara implements REQ-MULTI-WORKSPACE
export function crossesCargoHome(
  report: CargoMetadata,
  manifest: string,
  cwd: string,
  previousCwd = cwd,
): boolean {
  const configured = process.env.CARGO_HOME;
  const home = configured
    ? resolve(cwd, configured)
    : join(process.env.HOME || homedir(), ".cargo");
  const folder = dirname(manifest);
  // A relative CARGO_HOME may have stopped the previous search instead.
  if (configured && previousCwd !== cwd) {
    const previous = resolve(previousCwd, configured);
    if (previous !== home && folder.startsWith(previous + sep)) {
      return true;
    }
  }
  return (
    folder.startsWith(home + sep) &&
    report.workspace_root !== home &&
    !report.workspace_root.startsWith(home + sep)
  );
}

function covers(report: CargoMetadata, manifest: string): boolean {
  return (
    join(report.workspace_root, "Cargo.toml") === manifest ||
    report.packages.some((pkg) => pkg.manifest_path === manifest)
  );
}

// Candidate root manifests (real paths) that Cargo may pick for `given`, or `"any"`
// when `package.workspace` / unreadable TOML prevents narrowing without running Cargo.
// @mara implements REQ-INFERRED-PROJECTS
export function possibleRoots(given: string): PossibleRoots {
  // Cargo normalises the path it is given as text, before following links.
  const manifest = resolve(given);
  const own = readManifest(manifest);
  if (own === undefined || pointsToRoot(own)) {
    return "any";
  }
  const roots = new Set([realPath(manifest)]);
  if (own.workspace !== undefined) {
    return roots;
  }
  for (const start of [dirname(manifest), dirname(realPath(manifest))]) {
    for (let above = dirname(start); ; above = dirname(above)) {
      const candidate = join(above, "Cargo.toml");
      if (existsSync(candidate)) {
        const read = readManifest(candidate);
        if (read === undefined || pointsToRoot(read)) {
          return "any";
        }
        roots.add(realPath(candidate));
      }
      if (dirname(above) === above) {
        break;
      }
    }
  }
  return roots;
}

function readManifest(path: string): Record<string, unknown> | undefined {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function pointsToRoot(manifest: Record<string, unknown>): boolean {
  return namesWorkspace(manifest.package) || namesWorkspace(manifest.project);
}

export type PossibleRoots = ReadonlySet<string> | "any";

function namesWorkspace(table: unknown): boolean {
  return isRecord(table) && "workspace" in table;
}

function mayShare(roots: PossibleRoots, others: PossibleRoots): boolean {
  if (roots === "any" || others === "any") {
    return true;
  }
  for (const root of roots) {
    if (others.has(root)) {
      return true;
    }
  }
  return false;
}
