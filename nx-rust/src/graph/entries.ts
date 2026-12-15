import type { NxJsonConfiguration } from "@nx/devkit";
import { relative } from "node:path";
import { compareText, formatList, messageOf } from "../common";
import { ComputationReports } from "./computation-reports";
import {
  type CargoDiscovery,
  type CargoWorkspace,
  claimedMembers,
  discoverReportedWorkspaces,
  type ReportedWorkspace,
} from "./discovery";
import { nxGraphInternals } from "./nx-internals";
import { isThisPlugin, pluginPackageName } from "./plugin-package";

export const manifestPattern = "**/Cargo.toml";

export interface EntryView {
  readonly self: number | undefined;
  readonly entries: readonly ReceivingEntry[];
}

interface ReceivingEntry {
  index: number;
  manifests: ReadonlySet<string>;
}

// @mara implements REQ-MULTI-WORKSPACE
export async function checkEntries(
  discovery: CargoDiscovery,
  handed: readonly string[],
  nxJson: NxJsonConfiguration | undefined,
  reports: ComputationReports,
): Promise<EntryView | undefined> {
  const { workspaceRoot } = discovery;
  const own = (nxJson?.plugins ?? [])
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => isThisPlugin(entry, workspaceRoot));
  if (own.length < 2) {
    return undefined;
  }
  const nx = nxGraphInternals(workspaceRoot);
  const entries: ReceivingEntry[] = [];
  for (const { entry, index } of own) {
    const include = typeof entry === "string" ? undefined : entry.include;
    const exclude = typeof entry === "string" ? undefined : entry.exclude;
    try {
      const files = await nx.pluginFiles(workspaceRoot, manifestPattern, include, exclude);
      entries.push({
        index,
        manifests: new Set(nx.findMatchingConfigFiles(files, include, exclude)),
      });
    } catch (error) {
      throw cannotTell(
        `it could not work out as Nx does which Cargo.toml files Nx hands plugins[${index}] (${messageOf(error)})`,
        'Give the "include" and "exclude" of each entry as lists of glob patterns, such as ["rust/**"]. If they are, run nx reset and try again, and if the error remains, please report it at https://github.com/convesoft/nx-rust/issues together with the Nx version and command.',
      );
    }
  }
  const given = new Set(handed);
  const self = entries.find(
    (entry) =>
      entry.manifests.size === given.size &&
      [...given].every((manifest) => entry.manifests.has(manifest)),
  );
  if (self === undefined) {
    throw cannotTell(
      `working out the Cargo.toml files of each of them as Nx does gives none of them exactly the ${given.size} that Nx handed this entry${differenceExample(given, entries)}`,
      `Where a Cargo.toml was added or removed while Nx created the graph, run the command again; otherwise name the plugin in nx.json by its package name, ${pluginPackageName}, and if the error remains, please report it at https://github.com/convesoft/nx-rust/issues together with the Nx version and command.`,
    );
  }
  const problems: string[] = [];
  const received = new Set(entries.flatMap((entry) => [...entry.manifests]));
  const byRoot = [...discovery.workspaces].sort((a, b) => compareText(a.root, b.root));
  for (const workspace of byRoot) {
    const members = await claimedMembers(workspace.report, received, workspaceRoot, reports);
    const workspaceManifests = [
      ...new Set([
        workspace.rootManifest,
        ...members.map((pkg) => relative(workspaceRoot, pkg.manifest_path)).sort(),
      ]),
    ];
    const receiving = entries.flatMap(({ index, manifests }) => {
      const first = workspaceManifests.find((manifest) => manifests.has(manifest));
      return first === undefined
        ? []
        : [{ index, first, count: workspaceManifests.filter((m) => manifests.has(m)).length }];
    });
    if (receiving.length > 1) {
      problems.push(overlapMessage(workspace, receiving));
    }
  }
  if (problems.length > 0) {
    throw new Error(problems.join("\n\n"));
  }
  return { self: discovery.workspaces.length > 0 ? self.index : undefined, entries };
}

// @mara implements REQ-CACHE-OUTPUTS
export async function otherEntriesWorkspaces(
  discovery: CargoDiscovery,
  view: EntryView | undefined,
  reports: ComputationReports | undefined,
): Promise<ReportedWorkspace[]> {
  if (view === undefined || view.self === undefined) {
    return [];
  }
  const remaining = [
    ...new Set(
      view.entries
        .filter((entry) => entry.index !== view.self)
        .flatMap((entry) => [...entry.manifests]),
    ),
  ];
  return discoverReportedWorkspaces(
    remaining,
    discovery.workspaceRoot,
    reports ?? new ComputationReports(),
    { ignoreErrors: true },
  );
}

// @mara implements REQ-DIAGNOSTICS
export function warnsHere(view: EntryView | undefined, manifests: readonly string[]): boolean {
  if (view === undefined) {
    return true;
  }
  const places = manifests
    .map((manifest) => view.entries.find((entry) => entry.manifests.has(manifest))?.index)
    .filter((place) => place !== undefined);
  return places.length === 0 || Math.min(...places) === view.self;
}

function overlapMessage(
  workspace: CargoWorkspace,
  receiving: readonly { index: number; first: string; count: number }[],
): string {
  const places = receiving.map(({ index }) => `plugins[${index}]`);
  const listed = formatList(places);
  const where = workspace.root === "." ? "the repository root" : `${workspace.root}/`;
  const what = receiving
    .map(
      ({ index, first, count }) =>
        `plugins[${index}] receives ${first}${count > 1 ? ` and ${count - 1} more of its manifests` : ""}`,
    )
    .join(", ");
  const exclude =
    workspace.root === "."
      ? `an "exclude" that leaves out its manifests, ${workspace.rootManifest} and those of its members`
      : `an "exclude" that leaves out the workspace, such as "${workspace.root}/**"`;
  return [
    `nx-rust: the entries ${listed} of ${pluginPackageName} in nx.json ${places.length === 2 ? "both" : "all"} receive manifests of the Cargo workspace in ${where} (${what}), so that each would create projects of that workspace with its own options, which Nx would merge.`,
    `A Cargo workspace belongs to one entry of the plugin. Give all but one of these entries ${exclude}, or narrow their "include", so that one entry receives all its manifests.`,
  ].join("\n");
}

function differenceExample(given: ReadonlySet<string>, entries: readonly ReceivingEntry[]): string {
  const shared = (entry: ReceivingEntry) =>
    [...given].filter((manifest) => entry.manifests.has(manifest)).length;
  const closest = [...entries].sort((a, b) => shared(b) - shared(a))[0];
  if (closest === undefined) {
    return "";
  }
  const missing = [...given].find((manifest) => !closest.manifests.has(manifest));
  if (missing !== undefined) {
    return `: it was handed ${missing}, which Nx would not hand plugins[${closest.index}]`;
  }
  const extra = [...closest.manifests].find((manifest) => !given.has(manifest));
  return extra === undefined
    ? ""
    : `: it was not handed ${extra}, which Nx would hand plugins[${closest.index}]`;
}

function cannotTell(because: string, remedy: string): Error {
  return new Error(
    [
      `nx-rust could not tell whether entries of ${pluginPackageName} in nx.json receive manifests of one Cargo workspace, which it refuses, because ${because}.`,
      remedy,
    ].join("\n"),
  );
}
