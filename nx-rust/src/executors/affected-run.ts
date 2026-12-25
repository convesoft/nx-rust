import type { ExecutorContext } from "@nx/devkit";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hostTriple } from "../cargo/host-triple";
import type { CargoPackage } from "../cargo/metadata";
import { forwardSignals } from "../cargo/run-cargo";
import { pickedTriples, pickText } from "../cargo/target-triples";
import { formatList } from "../common";
import { loadNxNative, type MatchGlobPaths } from "../compatibility/nx-bridge";
import { cargoMetadataOf } from "../graph/collisions";
import { targetCargoMetadataKey } from "../graph/targets";
import {
  affectedStatusArguments,
  collectionsProblem,
  type CrateSelection,
  diffRelativeVariables,
  gitChangedFiles,
  gitIgnored,
  packageOf,
  readAffectedReport,
  type SelectedTest,
  selectionFiltersets,
  usableCollections,
  type WideningContext,
  type WideningCrate,
  type WideningMember,
  widenSelection,
} from "./affected";
import { type InputPlacement, inputPlacement } from "./affected-inputs";
import {
  type BaselineContext,
  buildBaselineContext,
  contextDifferences,
  readContextRecord,
} from "./baseline-context";
import {
  type CoveragePaths,
  coveragePaths,
  reportedPathsProblem,
  targetRoots,
} from "./coverage-paths";
import { type CargoInvocation, cargoEnvironment, printCommand } from "./cargo-invocation";
import { withoutManifestComments } from "./manifest-comments";
import { nxTaskFileParts, NxTaskFilesError } from "./nx-task-files";
import type { PreparedTask } from "./task";
import { hashedModeProblem, recordSubset, type TestMode, testModeText } from "./test-mode";

export interface AffectedMember {
  prepared: PreparedTask;
  context: ExecutorContext;
}

export type AffectedOutcome =
  | { kind: "full"; reason: string }
  | { kind: "selection"; filtersets: string[]; crates: Map<string, CrateSelection> };

export interface StatusRunResult {
  code: number | null;
  signal: string | null;
  failure?: string;
  stderr: string;
  text: string | undefined;
}

/**
 * Selects tests for a nextest group in affected mode (`REQ-AFFECTED-TESTS`, `REQ-SELECTION-SAFETY`),
 * falling back to the full suite on any doubt and recording the subset before returning it.
 */
// @mara implements ADR-TEST-SELECTOR
// @mara implements REQ-AFFECTED-TESTS
// @mara implements REQ-SELECTION-SAFETY
export async function affectedSelection(
  members: readonly AffectedMember[],
  workspaceMembers: readonly CargoPackage[],
  runArgs: readonly string[],
  verbose: boolean,
): Promise<AffectedOutcome> {
  const full = (reason: string): AffectedOutcome => ({ kind: "full", reason });
  const [first] = members;
  const mode = first?.prepared.testMode?.mode;
  if (first === undefined || mode?.kind !== "affected")
    return full("the group is not in affected mode");
  const { cwd, env, workspaceRoot } = first.prepared;
  const { root, projectGraph: graph, nxJsonConfiguration } = first.context;
  const text = testModeText(mode);
  const hashed = hashedModeProblem(env, root, workspaceRoot, text);
  if (hashed !== undefined) return full(hashed);
  const testTarget = first.context.targetName ?? "test";
  if (graph === undefined) return full("Nx gave the executor no project graph");
  const projects = projectsOfMembers(first.context, workspaceMembers, workspaceRoot);
  const groupProjects = members.map((member) => member.context.projectName ?? "");
  const inspectedProjects = [
    ...new Set([
      ...groupProjects,
      ...workspaceMembers
        .filter((pkg) => pkg.targets.some((target) => target.kind.includes("bin")))
        .map((pkg) => projects.get(pkg.name))
        .filter((project): project is string => project !== undefined),
    ]),
  ];
  const inspect = async (reset: boolean): Promise<InputPlacement | { problem: string }> => {
    try {
      // Inspector and glob share Nx's process-wide file list; an earlier group or status can write files.
      if (reset) nxTaskFileParts(root).reset();
      return await inputPlacement(root, graph, nxJsonConfiguration, inspectedProjects, testTarget);
    } catch (error) {
      if (error instanceof NxTaskFilesError) {
        return {
          problem: `@convesoft/nx-rust cannot read the test inputs from the installed Nx (${error.message})`,
        };
      }
      throw error;
    }
  };
  const initial = await inspect(false);
  if ("problem" in initial) return full(initial.problem);
  const context = contextProblem(first.prepared, members, initial, mode, root);
  if ("problem" in context) return full(context.problem);
  if (!isDeepStrictEqual(context.record.executables ?? [], mode.executables ?? [])) {
    return full("the record of the baseline's context changed after the plugin read the test mode");
  }
  // Before status, which opens the database for writing.
  const paths = coveragePaths(cwd, targetRoots(workspaceMembers, cwd), env);
  if ("problem" in paths) return full(paths.problem);
  const statusRun = await runAffectedStatus(
    "nx-rust-affected-",
    cwd,
    env,
    (file) => affectedStatusArguments(runArgs, file),
    verbose ? members.map((member) => member.prepared.task).join(", ") : undefined,
  );
  const status = readAffectedReport(statusRun, statusRun.text, statusRun.stderr);
  if ("problem" in status) return full(status.problem);
  const { report } = status;
  const moved = collectionsProblem(report, mode.commits);
  if (moved !== undefined) return full(moved);
  // Re-read context record: a concurrent collection of the same commit in another context changes only the record.
  const again = readContextRecord(cwd);
  if (!("context" in again) || !isDeepStrictEqual(again.context, context.record)) {
    return full(
      "the record of the baseline's context changed while the task ran, as a collection that ran meanwhile changes it",
    );
  }
  const changed = gitChangedFiles(cwd, root, usableCollections(report), env);
  if ("problem" in changed) return full(`git cannot name the changed files: ${changed.problem}`);
  // Use the post-Git inspection for ownership, even when Git lists no changes.
  const placement = await inspect(true);
  if ("problem" in placement) return full(placement.problem);
  // An ignored input can appear or disappear during status; Git reports neither.
  const inputFiles = new Set(
    [initial, placement].flatMap((s) =>
      groupProjects.flatMap((project) => [...(s.inputs.get(project)?.files ?? [])]),
    ),
  );
  const fromTop = [...inputFiles].map((file) =>
    relative(changed.top, join(root, file)).split(sep).join("/"),
  );
  const outside = [...inputFiles].filter((_, index) => fromTop[index].startsWith("../"));
  if (outside.length > 0) {
    return full(
      `${formatList(outside.slice(0, 3))}, an input of the group's tests, lies outside the git repository in ${changed.top}, so git cannot say whether it changed`,
    );
  }
  const ignored = gitIgnored(changed.top, fromTop, env);
  if ("problem" in ignored)
    return full(`git cannot say which inputs it ignores: ${ignored.problem}`);
  if (ignored.length > 0) {
    return full(
      `git ignores ${formatList(ignored.slice(0, 3))}, an input of the group's tests, so it cannot say whether that changed`,
    );
  }
  const workspaceFolder = workspaceRoot === "." ? "" : workspaceRoot.split(sep).join("/");
  const unread = reportedPathsProblem(report, changed.files, workspaceFolder, paths);
  if (unread !== undefined) return full(unread);
  const widening = wideningContext({
    context: first.context,
    workspaceMembers,
    workspaceFolder,
    paths,
    placement,
    projects,
    testTarget,
    crates: members.map((member) => ({
      name: member.prepared.crate ?? "",
      optedOut: member.prepared.options.affectedTests === false,
    })),
    executables: mode.executables ?? [],
  });
  const widened = widenSelection(
    { ...report, selected: withoutDeletedBinaries(report.selected, workspaceMembers) },
    withoutManifestComments(
      changed.files,
      widening,
      { cwd, commits: usableCollections(report), upTo: "working tree" },
      env,
    ),
    widening,
  );
  if (widened.kind === "full") return widened;
  if (!recordSubset(env, root, workspaceRoot, text)) {
    return full(
      "the command's record of the test mode cannot be written, so a later hash of this command could not see that a subset ran",
    );
  }
  return {
    kind: "selection",
    filtersets: selectionFiltersets(widened.crates),
    crates: widened.crates,
  };
}

/**
 * The selected tests without those of a test binary that is gone, such as one whose file was
 * deleted. cargo-affected selects them by their stored coverage, and nextest refuses a filterset
 * that names a binary it does not have.
 */
export function withoutDeletedBinaries(
  selected: readonly SelectedTest[],
  members: readonly CargoPackage[],
): SelectedTest[] {
  const binaries = new Map(members.map((pkg) => [pkg.name, binaryIds(pkg)]));
  return selected.filter(({ binary }) => binaries.get(packageOf(binary))?.has(binary) !== false);
}

/** The IDs that nextest gives the test binaries of a package. */
function binaryIds(pkg: CargoPackage): Set<string> {
  return new Set(
    pkg.targets
      .filter(({ kind }) => !kind.every((entry) => entry === "custom-build"))
      .map(({ name, kind }) => {
        if (kind.includes("test")) return `${pkg.name}::${name}`;
        const other = ["bin", "example", "bench"].find((entry) => kind.includes(entry));
        return other === undefined ? pkg.name : `${pkg.name}::${other}/${name}`;
      }),
  );
}

/** What `widenSelection` reads of the workspace, for a test run and for the baseline's collection. */
export function wideningContext(options: {
  context: ExecutorContext;
  workspaceMembers: readonly CargoPackage[];
  workspaceFolder: string;
  paths: CoveragePaths;
  placement: InputPlacement;
  projects: ReadonlyMap<string, string>;
  testTarget: string;
  crates: readonly WideningCrate[];
  executables: readonly string[];
}): WideningContext {
  const { context, workspaceMembers, placement, projects } = options;
  const toProject = new Map([...projects].map(([name, project]) => [project, name]));
  return {
    workspaceFolder: options.workspaceFolder,
    storedPrefix: options.paths.stored,
    members: workspaceMembers.map((pkg) => wideningMember(pkg, context.root)),
    crates: options.crates,
    owners: (path) =>
      placement
        .owners(path)
        ?.map((project) => toProject.get(project))
        .filter((name): name is string => name !== undefined),
    holdsFileBelow(crate, below) {
      const files = placement.inputs.get(projects.get(crate) ?? "")?.files;
      // Every crate's test holds every member's Cargo.toml, which reaches no binary.
      return [...(files ?? [])].some(
        (file) => file.startsWith(`${below}/`) && file !== `${below}/Cargo.toml`,
      );
    },
    coveredExecutables: new Set(options.executables),
    declared: declaredFilesets(context, workspaceMembers, projects, options.testTarget),
  };
}

export function projectsOfMembers(
  context: ExecutorContext,
  members: readonly CargoPackage[],
  workspaceRoot: string,
): Map<string, string> {
  const names = new Set(members.map((pkg) => pkg.name));
  const projects = new Map<string, string>();
  for (const [name, project] of Object.entries(context.projectsConfigurations?.projects ?? {})) {
    const cargo = cargoMetadataOf(project);
    if (
      cargo?.packageName !== undefined &&
      names.has(cargo.packageName) &&
      dirname(cargo.workspaceManifest) === workspaceRoot
    ) {
      projects.set(cargo.packageName, name);
    }
  }
  return projects;
}

function wideningMember(pkg: CargoPackage, root: string): WideningMember {
  const toPosix = (p: string) => relative(root, p).split(sep).join("/");
  const folder = toPosix(dirname(pkg.manifest_path));
  const buildScript = pkg.targets
    .filter((target) => target.kind.includes("custom-build"))
    .flatMap((target) => {
      const source = (target as { src_path?: unknown }).src_path;
      if (typeof source !== "string") return [];
      const file = toPosix(source);
      const holder = file.slice(0, file.lastIndexOf("/"));
      return holder === folder ? [file] : [file, holder];
    });
  return {
    name: pkg.name,
    folder,
    procMacro: pkg.targets.some((target) => target.kind.includes("proc-macro")),
    buildScript,
    hasBinary: pkg.targets.some((target) => target.kind.includes("bin")),
    dependsOn: [
      ...new Set(
        (pkg.dependencies ?? [])
          .filter((dependency) => typeof dependency.path === "string")
          .map((dependency) => dependency.name),
      ),
    ],
    linksInTests: (pkg.dependencies ?? [])
      .filter((dependency) => typeof dependency.path === "string" && dependency.kind !== "build")
      .map((dependency) => dependency.name),
  };
}

function declaredFilesets(
  context: ExecutorContext,
  members: readonly CargoPackage[],
  projects: ReadonlyMap<string, string>,
  testTarget: string,
): (path: string) => boolean {
  const patterns = new Set<string>();
  for (const pkg of members) {
    const project = projects.get(pkg.name);
    const metadata =
      project === undefined
        ? undefined
        : (context.projectsConfigurations?.projects?.[project]?.targets?.[testTarget]?.metadata?.[
            targetCargoMetadataKey
          ] as { declaredFiles?: unknown } | undefined);
    for (const pattern of Array.isArray(metadata?.declaredFiles) ? metadata.declaredFiles : []) {
      if (typeof pattern === "string") patterns.add(pattern.replace(/^\{workspaceRoot\}\/?/, ""));
    }
  }
  if (patterns.size === 0) return () => false;
  let match: MatchGlobPaths | undefined;
  try {
    match = loadNxNative(context.root).matchGlobPaths;
  } catch {
    match = undefined;
  }
  return (path) => (match === undefined ? true : match([...patterns], [path])[0] === true);
}

function contextProblem(
  prepared: PreparedTask,
  members: readonly AffectedMember[],
  placement: InputPlacement,
  mode: Extract<TestMode, { kind: "affected" }>,
  repositoryRoot: string,
): { problem: string } | { record: BaselineContext } {
  const record = readContextRecord(prepared.cwd);
  if ("problem" in record) return record;
  const taskInputs = members
    .map((member) => placement.inputs.get(member.context.projectName ?? ""))
    .filter((inputs) => inputs !== undefined);
  const current = buildBaselineContext(
    prepared.options,
    contextTriple(prepared.cwd, prepared.env),
    taskInputs,
    repositoryRoot,
    prepared.env,
  );
  if ("problem" in current) return current;
  const differences = contextDifferences(record.context, current.context);
  return differences.length === 0
    ? { record: record.context }
    : {
        problem: `the baseline ${mode.commits.join(",")} was collected in another context: ${formatList(differences)} ${differences.length === 1 ? "differs" : "differ"}`,
      };
}

export function contextTriple(workspaceRoot: string, env: NodeJS.ProcessEnv): string {
  const picked = pickedTriples(workspaceRoot, env);
  return picked.kind === "none"
    ? `host ${hostTriple(workspaceRoot, env) ?? "unknown"}`
    : pickText(picked);
}

/** Runs `cargo affected status` into a temporary report file with `diff.relative` and signal forwarding. */
export async function runAffectedStatus(
  prefix: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  argsFor: (reportFile: string) => string[],
  verboseLabel?: string,
): Promise<StatusRunResult> {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  const file = join(folder, "report.json");
  const invocation: CargoInvocation = { args: argsFor(file), cwd, env: diffRelativeVariables(env) };
  try {
    if (verboseLabel !== undefined) await printCommand(verboseLabel, invocation);
    const run = await new Promise<Omit<StatusRunResult, "text">>((resolve) => {
      const child = spawn("cargo", invocation.args, {
        cwd: invocation.cwd,
        env: cargoEnvironment(invocation, env),
        stdio: ["ignore", "ignore", "pipe"],
      });
      const stderr: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      const stop = forwardSignals(child);
      const finish = (code: number | null, signal: string | null, failure?: string) => {
        stop();
        resolve({ code, signal, failure, stderr: Buffer.concat(stderr).toString("utf8") });
      };
      child.on("error", (error) => finish(null, null, error.message));
      child.on("close", (code, signal) => finish(code, signal));
    });
    let text: string | undefined;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      text = undefined;
    }
    return { ...run, text };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
