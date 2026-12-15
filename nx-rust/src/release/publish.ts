import type { ExecutorContext, Task } from "@nx/devkit";
import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CargoDependency, CargoMetadata, CargoPackage } from "../cargo/metadata";
import { compareText, formatList, messageOf } from "../common";
import type { CargoInvocation } from "../executors/cargo-invocation";
import { declaredOptionsOf } from "../executors/declared-options";
import { readTaskDotenv, type TaskDotenv } from "../executors/dotenv-check";
import { recordedNxCommand } from "../executors/nx-command";
import type { TaskEnvironment } from "../executors/task-dotenv";
import { nxTaskConfiguration, TaskEnvironmentError } from "../executors/task-env";
import { projectWarnings } from "../executors/task-guards";
import { type ExecutorOptions, ignoredOptionLine } from "../executors/task-options";
import { cargoMetadataOf } from "../graph/collisions";
import { leavesFolder, realPath } from "../graph/real-path";
import {
  releasePublishExecutor,
  releasePublishTarget,
  targetCargoMetadataKey,
} from "../graph/targets";
import { hackCrateName } from "../graph/unification";
import { parseManifest } from "./manifests";
import { type MemberEntry, resolveMemberEntries } from "./places";
import {
  crateKey,
  isCratesIoIndex,
  type Lookup,
  lookUp,
  lookupArguments,
  probeArguments,
  probeRegistry,
  publishArguments,
  refusedPublishList,
  refusedReplacedCratesIo,
  refusedStaleLockfile,
  refusedUncommittedChanges,
  type Registry,
  registryFromProbe,
  registryKey,
  registryLabel,
  registryNamed,
  runCapturedCargo,
  shownLabel,
  uploadedCrates,
  verifiedCrates,
} from "./publish-cargo";
import { dotenvDifferences, dotenvSettings, settingDifferences } from "./publish-settings";
import { readWorkspaceReport } from "./repository";

export interface PublishInput {
  id: string;
  task: Task;
  options: Record<string, unknown>;
  environment: TaskEnvironment;
}

export interface PublishResult {
  success: boolean;
  status: "success" | "failure";
  terminalOutput: string;
  startTime: number;
  endTime: number;
}

export interface PublishReport {
  task: string;
  result: PublishResult;
}

export interface PublishRun {
  context: ExecutorContext;
  announce?: (tasks: string, invocation: CargoInvocation) => Promise<void>;
}

interface Crate {
  name: string;
  version: string;
  manifest: string;
  folder: string;
  workspaceRoot: string;
  publish: string[] | null;
  dependencies: CargoDependency[];
  project?: string;
  hasPublishTarget: boolean;
  hack: boolean;
}

interface Runner {
  label: string;
  task: Task;
  env: NodeJS.ProcessEnv;
  envKey: string;
}

interface Prepared extends Runner {
  id: string;
  crate: Crate;
  dryRun: boolean;
  head: string[];
  start: number;
}

interface Other extends Prepared {
  foreign?: string;
}

type Target =
  | { kind: "registry"; registry: Registry; source: string }
  | { kind: "unknown"; reason: string };

interface DependencyLink {
  dependency: Crate;
  points: { kind: "crates-io" } | { kind: "named"; name: string; index: string };
  entryManifest: string;
}

interface Disagreement {
  task: Prepared;
  message: string;
}

type Outcome =
  | { kind: "failed"; lines: string[] }
  | { kind: "succeeded"; lines: string[] }
  | { kind: "not-verified"; lines: string[] };

class LinkError extends Error {}

// Per-task Nx variables stripped so tasks with otherwise identical environments share a cargo call.
const perTaskVariables = [
  "NX_TASK_TARGET_PROJECT",
  "NX_TASK_TARGET_TARGET",
  "NX_TASK_TARGET_CONFIGURATION",
  "LERNA_PACKAGE_NAME",
];

const npmOptions: Readonly<Record<string, string>> = {
  tag: "distribution tags",
  access: "access levels",
  otp: "one-time passwords",
};

const hakariPublishing = "https://docs.rs/cargo-hakari/latest/cargo_hakari/publishing";

// @mara implements REQ-RELEASE
// @mara implements ADR-BATCHED-PUBLISH
export async function* publishTasks(
  inputs: readonly PublishInput[],
  run: PublishRun,
): AsyncGenerator<PublishReport> {
  const reported = new Set<string>();
  const report = (
    id: string,
    start: number,
    success: boolean,
    lines: readonly string[],
  ): PublishReport => {
    reported.add(id);
    const output = lines.join("\n");
    return {
      task: id,
      result: {
        success,
        status: success ? "success" : "failure",
        terminalOutput: output === "" || output.endsWith("\n") ? output : `${output}\n`,
        startTime: start,
        endTime: Date.now(),
      },
    };
  };
  try {
    const publisher = new Publisher(run, inputs);
    const prepared: Prepared[] = [];
    for (const input of inputs) {
      const start = Date.now();
      const outcome = publisher.prepare(input, start);
      if ("failed" in outcome) {
        publisher.refuse(input);
        yield report(input.id, start, false, outcome.failed);
      } else {
        prepared.push(outcome);
      }
    }
    for await (const [task, success, lines] of publisher.publish(prepared)) {
      yield report(task.id, task.start, success, [...task.head, ...lines]);
    }
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    for (const input of inputs.filter(({ id }) => !reported.has(id))) {
      yield report(input.id, Date.now(), false, [
        `${labelOf(input.task)}: @convesoft/nx-rust could not publish this crate, and nothing was uploaded for it. This is a defect of the plugin; please report it with this output.`,
        message,
      ]);
    }
  }
}

class Publisher {
  private readonly context: ExecutorContext;
  private readonly root: string;
  private readonly executor: ExecutorOptions;
  private readonly projects = new Map<
    string,
    { project: string; workspaceRoot: string; hasPublishTarget: boolean }
  >();
  private readonly reports = new Map<string, CargoMetadata | { failure: string }>();
  private readonly hackCrates = new Map<string, string | undefined>();
  private readonly linksOf = new Map<Prepared, Promise<DependencyLink[]>>();
  private readonly dotenvs = new Map<string, TaskDotenv | { failure: string }>();
  private readonly targets = new Map<string, Promise<Target>>();
  private readonly probes = new Map<string, Promise<Target>>();
  private readonly found = new Set<string>();
  private byFolder = new Map<string, Prepared>();
  private readonly othersByFolder = new Map<string, Other>();
  private readonly received: ReadonlySet<string>;
  private readonly refused = new Map<string, string>();

  constructor(
    private readonly run: PublishRun,
    inputs: readonly PublishInput[],
  ) {
    this.context = run.context;
    this.root = run.context.root;
    this.received = new Set(inputs.map((input) => input.id));
    this.executor = {
      name: releasePublishExecutor,
      shortName: "release-publish",
      declared: declaredOptionsOf(releasePublishExecutor),
    };
    for (const [name, project] of Object.entries(
      this.context.projectsConfigurations?.projects ?? {},
    )) {
      const cargo = cargoMetadataOf(project);
      if (cargo?.packageName === undefined) {
        continue;
      }
      this.projects.set(realPath(join(this.root, dirname(cargo.manifest))), {
        project: name,
        workspaceRoot: realPath(join(this.root, dirname(cargo.workspaceManifest))),
        hasPublishTarget: project.targets?.[releasePublishTarget] !== undefined,
      });
    }
  }

  private projectOf(name: string) {
    return this.context.projectsConfigurations?.projects?.[name];
  }

  refuse(input: PublishInput): void {
    const project = this.projectOf(input.task.target.project);
    const cargo = project === undefined ? undefined : cargoMetadataOf(project);
    if (cargo?.packageName !== undefined) {
      this.refused.set(realPath(join(this.root, dirname(cargo.manifest))), labelOf(input.task));
    }
  }

  prepare(input: PublishInput, start: number): Prepared | { failed: string[] } {
    const { task } = input;
    const label = labelOf(task);
    const project = this.projectOf(task.target.project);
    const taskContext = contextOf(task, this.context);
    const head = project === undefined ? [] : projectWarnings(taskContext);
    const fail = (...lines: string[]) => ({ failed: [...head, ...lines] });
    const metadata = taskContext.target?.metadata?.[targetCargoMetadataKey] as
      | { target?: unknown }
      | undefined;
    const cargo = project === undefined ? undefined : cargoMetadataOf(project);
    if (metadata?.target !== releasePublishTarget || cargo?.packageName === undefined) {
      return fail(
        `${label}: ${releasePublishExecutor} runs only the target ${releasePublishTarget} that @convesoft/nx-rust infers for a crate, and ${label} is not one of them. Nothing was published. Remove the target, or let the plugin infer it.`,
      );
    }
    if ("failure" in input.environment) {
      return fail(input.environment.failure);
    }
    this.dotenvs.set(input.id, input.environment.dotenv);
    const options = input.options;
    if (Object.prototype.hasOwnProperty.call(options, "registry")) {
      return fail(registryOptionMessage(label, options.registry, task));
    }
    const lines: string[] = [];
    for (const [name, value] of Object.entries(options)) {
      if (name.startsWith("__") || this.executor.declared.has(name)) {
        continue;
      }
      lines.push(
        name in npmOptions
          ? npmOptionLine(label, name, value, task)
          : ignoredOptionLine(
              {
                task: label,
                target: releasePublishTarget,
                executor: this.executor,
                options,
                configured: configuredOptions(taskContext),
                graphTask: task,
                record: recordedNxCommand(input.environment.env),
              },
              name,
              value,
              "unknown",
            ),
      );
    }
    const env = { ...input.environment.env };
    for (const name of perTaskVariables) {
      delete env[name];
    }
    const envKey = environmentKey(env);
    const folder = realPath(join(this.root, dirname(cargo.manifest)));
    const workspaceRoot = realPath(join(this.root, dirname(cargo.workspaceManifest)));
    const report = this.reportOf(workspaceRoot, env, envKey);
    if ("failure" in report) {
      return fail(...lines, `${label}: ${report.failure}`);
    }
    const pkg = packageIn(report, folder);
    if (pkg === undefined) {
      return fail(
        ...lines,
        `${label}: the report of the Cargo workspace in ${folderLabel(this.root, workspaceRoot)} has no crate with the manifest ${cargo.manifest}, so nothing was published. Run the command again; if the crate moved, Nx's project graph is out of date.`,
      );
    }
    return {
      id: input.id,
      label,
      task: withProjectRoot(task, project?.root),
      crate: this.crateOf(pkg, workspaceRoot, report),
      env,
      envKey,
      dryRun: options.dryRun === true || env.NX_DRY_RUN === "true",
      head: [...head, ...lines],
      start,
    };
  }

  async *publish(tasks: readonly Prepared[]): AsyncGenerator<[Prepared, boolean, string[]]> {
    const outcomes = new Map<Prepared, Outcome>();
    const byFolder = new Map(tasks.map((task) => [task.crate.folder, task]));
    this.byFolder = byFolder;
    const calls = new Map<string, { registry: Registry; tasks: Prepared[] }>();
    const targeted: Prepared[] = [];
    for (const task of tasks) {
      const target = await this.targetOf(task.crate, task);
      if (target.kind === "unknown") {
        outcomes.set(task, { kind: "failed", lines: [`${task.label}: ${target.reason}`] });
        yield [task, false, [`${task.label}: ${target.reason}`]];
        continue;
      }
      targeted.push(task);
      const key = [
        task.crate.workspaceRoot,
        task.envKey,
        registryKey(target.registry),
        String(task.dryRun),
      ].join("\u0000");
      const call = calls.get(key) ?? { registry: target.registry, tasks: [] };
      call.tasks.push(task);
      calls.set(key, call);
    }
    const disagreements = await this.disagreements(targeted, this.otherRunTasks(tasks));
    if (disagreements.length > 0) {
      for (const task of targeted) {
        const own = disagreements.filter((disagreement) => disagreement.task === task);
        const lines =
          own.length > 0
            ? [
                ...own.map((disagreement) => disagreement.message),
                "  Because an upload cannot be undone, @convesoft/nx-rust uploads nothing of this run until this is corrected.",
              ]
            : [
                `${task.label}: @convesoft/nx-rust uploads nothing of this run, because the registry of a dependency of a crate that the run publishes cannot be established as the registry that the dependency goes to, and an upload cannot be undone. Nothing was uploaded for ${task.crate.name}. Correct what follows and run nx release publish again:`,
                ...disagreements.map((disagreement) => indented(disagreement.message)),
              ];
        outcomes.set(task, { kind: "failed", lines });
        yield [task, false, lines];
      }
      return;
    }
    for (const call of orderCalls([...calls.values()], (task) => dependencyFolders(task.crate))) {
      for await (const end of this.publishCall(call.registry, call.tasks, outcomes, byFolder)) {
        yield end;
      }
    }
  }

  private async disagreements(
    targeted: readonly Prepared[],
    others: readonly Other[],
  ): Promise<Disagreement[]> {
    const found: Disagreement[] = [];
    for (const task of [...targeted, ...others]) {
      let links: DependencyLink[];
      try {
        links = await this.crateLinks(task);
      } catch (error) {
        if (!(error instanceof LinkError)) {
          throw error;
        }
        continue;
      }
      const message = await this.disagreement(task, links);
      if (message !== undefined && (await this.reachesCargo(task))) {
        found.push({ task, message });
      }
    }
    return found;
  }

  private async disagreement(
    task: Prepared,
    links: readonly DependencyLink[],
  ): Promise<string | undefined> {
    const foreign = (task as Other).foreign;
    if (foreign !== undefined && links.length > 0) {
      return `${task.label}: ${task.crate.name} depends on ${links.map((link) => link.dependency.name).join(", ")}, and Nx runs ${task.label} on its own, so @convesoft/nx-rust cannot rebuild its environment, while ${foreign}. So it cannot establish where the dependencies of ${task.crate.name} go, and nothing was uploaded. Run nx release publish with batches, as it runs by default, or give the crates of one release the same Cargo settings, such as in the environment of the command or in .cargo/config.toml.`;
    }
    for (const link of links) {
      if (
        unpublishedMessage(task, link, relativePath(this.root, link.dependency.manifest)) !==
          undefined ||
        this.refused.has(link.dependency.folder)
      ) {
        continue;
      }
      const established = await this.dependencyTarget(task, link.dependency);
      if ("failure" in established) {
        return established.failure;
      }
      const elsewhere = publishedElsewhere(task, link, established, established.own);
      if (elsewhere !== undefined) {
        return elsewhere;
      }
    }
    return undefined;
  }

  private async reachesCargo(task: Prepared): Promise<boolean> {
    if ((task as Other).foreign !== undefined) {
      return true;
    }
    const target = await this.targetOf(task.crate, task);
    return (
      target.kind === "registry" &&
      (await this.lookupVersion(task.crate, target.registry, task)).kind === "missing"
    );
  }

  private async dependencyTarget(
    task: Prepared,
    dependency: Crate,
  ): Promise<{ target: Registry; source: string; own: Runner } | { failure: string }> {
    const own = this.ownRunner(dependency, task);
    if ("failure" in own) {
      return { failure: own.failure };
    }
    const target = await this.targetOf(dependency, own);
    if (target.kind === "unknown") {
      return {
        failure: `${task.label}: ${task.crate.name} depends on ${dependency.name}, whose target registry @convesoft/nx-rust cannot tell, so it publishes neither: ${target.reason}`,
      };
    }
    return { target: target.registry, source: target.source, own };
  }

  private async *publishCall(
    registry: Registry,
    tasks: readonly Prepared[],
    outcomes: Map<Prepared, Outcome>,
    byFolder: ReadonlyMap<string, Prepared>,
  ): AsyncGenerator<[Prepared, boolean, string[]]> {
    const [first] = tasks;
    const { env, dryRun } = first;
    const cwd = first.crate.workspaceRoot;
    const inCall = new Map(tasks.map((task) => [task.crate.folder, task]));
    const settle = (task: Prepared, outcome: Outcome) => {
      outcomes.set(task, outcome);
      inCall.delete(task.crate.folder);
    };
    for (const task of tasks) {
      const outcome = await this.checkTask(task, registry, inCall, outcomes, byFolder);
      if (outcome !== undefined) {
        settle(task, outcome);
      }
    }
    // Propagate exclusions to dependents within the call (except dependencies already in the registry).
    for (let changed = true; changed;) {
      changed = false;
      for (const task of inCall.values()) {
        for (const link of await this.crateLinks(task)) {
          const left = tasks.find(
            (other) =>
              other.crate.folder === link.dependency.folder && !inCall.has(other.crate.folder),
          );
          const outcome = left === undefined ? undefined : outcomes.get(left);
          if (left === undefined || outcome === undefined || outcome.kind === "succeeded") {
            continue;
          }
          settle(
            task,
            outcome.kind === "not-verified"
              ? { kind: "not-verified", lines: [notVerifiedMessage(task, left.crate, left.label)] }
              : {
                  kind: "failed",
                  lines: [
                    `${task.label}: ${task.crate.name} depends on ${left.crate.name}, which is left out of this cargo call because ${left.label} failed, so ${task.crate.name} is left out as well and nothing was uploaded for it. Correct what the output of ${left.label} reports and run nx release publish again.`,
                  ],
                },
          );
          changed = true;
          break;
        }
      }
    }
    for (const task of tasks) {
      const outcome = outcomes.get(task);
      if (outcome !== undefined) {
        yield [task, outcome.kind !== "failed", outcome.lines];
      }
    }
    const remaining = tasks.filter((task) => inCall.has(task.crate.folder));
    if (remaining.length === 0) {
      return;
    }
    const invocation: CargoInvocation = {
      args: publishArguments(
        remaining.map((task) => task.crate.name),
        registry,
        dryRun,
      ),
      cwd,
    };
    await this.run.announce?.(remaining.map((task) => task.label).join(", "), invocation);
    const result = await runCapturedCargo(invocation, env);
    const done = dryRun ? verifiedCrates(result.output) : uploadedCrates(result.output);
    const doneText = dryRun ? "verified" : "uploaded";
    const output = result.output.trimEnd();
    const staleLockfile = refusedStaleLockfile(result.output);
    const uncommitted = refusedUncommittedChanges(result.output);
    for (const task of remaining) {
      const crate = `${task.crate.name} ${task.crate.version}`;
      const success = done.has(crateKey(task.crate.name, task.crate.version));
      const lines = output === "" ? [] : [output];
      if (success && result.status !== 0) {
        lines.push(
          `${task.label}: cargo ${doneText} ${crate} before the call failed for another of its crates, whose task says why.`,
        );
      }
      if (!success) {
        if (staleLockfile) {
          lines.push(
            `${task.label}: Cargo.lock of the Cargo workspace in ${folderLabel(this.root, cwd)} does not match its manifests, and @convesoft/nx-rust passes --locked, so that publishing changes no tracked file. Run \`nx release version\`, which brings Cargo.lock up to date, commit the lockfile, and run nx release publish again.`,
          );
        }
        if (uncommitted) {
          lines.push(
            `${task.label}: cargo publishes committed files only, and @convesoft/nx-rust never passes --allow-dirty. Commit the new versions first: nx release commits them by default, while nx release version on its own only stages them unless its git settings ask for a commit. Then run nx release publish again.`,
          );
        }
        if (result.status === 0) {
          lines.push(
            `${task.label}: cargo publish succeeded, but its output does not show that ${crate} was ${doneText}, so @convesoft/nx-rust cannot tell whether it was and reports the task failed. Check ${registryLabel(registry)}, and run nx release publish again; a version that the registry has by then is left out.`,
          );
        } else if (!staleLockfile && !uncommitted) {
          const before = [...done].join(", ");
          lines.push(
            `${task.label}: cargo publish failed${before === "" ? "" : ` after it ${doneText} ${before}`}, and its output does not show that ${crate} was ${doneText}. Correct what cargo reports above and run nx release publish again; versions that the registry has by then are left out.`,
          );
        }
      }
      outcomes.set(task, success ? { kind: "succeeded", lines } : { kind: "failed", lines });
      yield [task, success, lines];
    }
  }

  private async checkTask(
    task: Prepared,
    registry: Registry,
    inCall: ReadonlyMap<string, Prepared>,
    outcomes: ReadonlyMap<Prepared, Outcome>,
    byFolder: ReadonlyMap<string, Prepared>,
  ): Promise<Outcome | undefined> {
    const { crate } = task;
    const failed = (line: string): Outcome => ({ kind: "failed", lines: [line] });
    const existing = await this.lookupVersion(crate, registry, task);
    if (existing.kind === "found") {
      return {
        kind: "succeeded",
        lines: [
          `${task.label}: ${crate.name} ${crate.version} is in ${registryLabel(registry)} already, so it is left out of cargo publish.`,
        ],
      };
    }
    if (existing.kind !== "missing") {
      return failed(
        lookupFailure(task, crate, registry, existing, folderLabel(this.root, crate.workspaceRoot)),
      );
    }
    let links: DependencyLink[];
    try {
      links = await this.crateLinks(task);
    } catch (error) {
      if (!(error instanceof LinkError)) {
        throw error;
      }
      return failed(`${task.label}: ${error.message}`);
    }
    for (const link of links) {
      const unpublished = unpublishedMessage(
        task,
        link,
        relativePath(this.root, link.dependency.manifest),
      );
      if (unpublished !== undefined) {
        return failed(unpublished);
      }
    }
    for (const { dependency } of links) {
      const refused = this.refused.get(dependency.folder);
      if (refused !== undefined) {
        return failed(refusedDependencyMessage(task, dependency, refused));
      }
    }
    let notVerified: Outcome | undefined;
    for (const link of links) {
      const { dependency } = link;
      const established = await this.dependencyTarget(task, dependency);
      if ("failure" in established) {
        return failed(established.failure);
      }
      const elsewhere = publishedElsewhere(task, link, established, established.own);
      if (elsewhere !== undefined) {
        return failed(elsewhere);
      }
      if (inCall.has(dependency.folder)) {
        continue;
      }
      const lookup = await this.lookupVersion(
        dependency,
        established.target,
        established.own,
        task.label,
      );
      if (lookup.kind === "found") {
        continue;
      }
      if (lookup.kind !== "missing") {
        return failed(
          lookupFailure(
            task,
            dependency,
            established.target,
            lookup,
            folderLabel(this.root, dependency.workspaceRoot),
          ),
        );
      }
      const dependencyTask = byFolder.get(dependency.folder);
      const depFailed =
        dependencyTask !== undefined && outcomes.get(dependencyTask)?.kind === "failed";
      if (
        task.dryRun &&
        dependency.hasPublishTarget &&
        dependency.project !== undefined &&
        !depFailed
      ) {
        notVerified ??= {
          kind: "not-verified",
          lines: [
            notVerifiedMessage(task, dependency, `${dependency.project}:${releasePublishTarget}`),
          ],
        };
        continue;
      }
      return failed(
        publishFirstMessage(
          task,
          dependency,
          established.target,
          depFailed ? dependencyTask : undefined,
        ),
      );
    }
    return notVerified;
  }

  private crateLinks(task: Prepared): Promise<DependencyLink[]> {
    return memo(this.linksOf, task, () => this.readLinks(task));
  }

  private async readLinks(task: Prepared): Promise<DependencyLink[]> {
    const { crate } = task;
    const links: DependencyLink[] = [];
    let entries: MemberEntry[] | undefined;
    for (const dependency of crate.dependencies) {
      if (
        (dependency.kind !== null && dependency.kind !== "build") ||
        dependency.path === undefined
      ) {
        continue;
      }
      const folder = realPath(dependency.path);
      if (leavesFolder(relative(realPath(this.root), folder))) {
        continue;
      }
      entries ??= resolveMemberEntries(
        join(crate.workspaceRoot, "Cargo.toml"),
        crate.manifest,
        this.root,
        (file) => {
          try {
            return parseManifest(readFileSync(file, "utf8"), relativePath(this.root, file));
          } catch (error) {
            throw new LinkError(
              `@convesoft/nx-rust cannot read ${relativePath(this.root, file)} to tell which registry the dependencies of ${crate.name} name (${messageOf(error)}), and nothing was uploaded for it. Correct the file and run nx release publish again.`,
            );
          }
        },
      );
      const entry = matchingEntry(entries, dependency, folder);
      if (entry === undefined) {
        throw new LinkError(
          `cargo reports a dependency of ${crate.name} on ${dependency.name} in ${dependency.path}, but @convesoft/nx-rust finds no entry for it in ${relativePath(this.root, crate.manifest)} or in the [workspace.dependencies] of its workspace, so it cannot tell which registry the entry names, and nothing was uploaded for ${crate.name}. Check that the manifests are saved and valid, and run nx release publish again.`,
        );
      }
      if (entry.requirement === undefined) {
        // Cargo itself refuses a normal/build path dependency without a version requirement.
        continue;
      }
      const target = this.crateAt(folder, crate, task);
      if ("failure" in target) {
        throw new LinkError(target.failure);
      }
      links.push({
        dependency: target,
        points: isCratesIoIndex(dependency.registry)
          ? { kind: "crates-io" }
          : { kind: "named", name: entry.registry ?? "", index: dependency.registry as string },
        entryManifest: relativePath(this.root, entry.manifest),
      });
    }
    return links;
  }

  private crateAt(folder: string, dependent: Crate, task: Prepared): Crate | { failure: string } {
    const candidates = [this.projects.get(folder)?.workspaceRoot, dependent.workspaceRoot, folder];
    for (const root of new Set(candidates.filter((root): root is string => root !== undefined))) {
      const report = this.reportOf(root, task.env, task.envKey);
      if ("failure" in report) {
        return report;
      }
      const pkg = packageIn(report, folder);
      if (pkg !== undefined) {
        return this.crateOf(pkg, realPath(report.workspace_root), report);
      }
    }
    return {
      failure: `@convesoft/nx-rust finds no crate in ${relativePath(this.root, folder)}, on which ${dependent.name} depends, in the report of its Cargo workspace, so it cannot check that crate's version in the registry, and nothing was uploaded for ${dependent.name}.`,
    };
  }

  private crateOf(pkg: CargoPackage, workspaceRoot: string, report: CargoMetadata): Crate {
    const folder = realPath(dirname(pkg.manifest_path));
    const project = this.projects.get(folder);
    if (!this.hackCrates.has(workspaceRoot)) {
      const members = new Set(report.workspace_members);
      this.hackCrates.set(
        workspaceRoot,
        hackCrateName(
          report.workspace_root,
          report.packages.filter((member) => members.has(member.id)).map((member) => member.name),
        ),
      );
    }
    return {
      name: pkg.name,
      version: pkg.version,
      manifest: pkg.manifest_path,
      folder,
      workspaceRoot,
      publish: Array.isArray(pkg.publish) ? pkg.publish : null,
      dependencies: pkg.dependencies ?? [],
      ...(project === undefined ? {} : { project: project.project }),
      hasPublishTarget: project?.hasPublishTarget ?? false,
      hack: this.hackCrates.get(workspaceRoot) === pkg.name,
    };
  }

  private reportOf(
    folder: string,
    env: NodeJS.ProcessEnv,
    envKey: string,
  ): CargoMetadata | { failure: string } {
    return memo(this.reports, `${folder}\u0000${envKey}`, () => {
      const label = folderLabel(this.root, folder);
      return readWorkspaceReport(folder, env, label, (message) => [
        `cargo metadata failed in ${label}, so @convesoft/nx-rust cannot read the crates and dependencies there, and nothing was uploaded: ${message}.`,
        "Correct what cargo reports, such as a `registry` key that names a registry no Cargo configuration names, and run nx release publish again.",
      ]);
    });
  }

  private otherRunTasks(tasks: readonly Prepared[]): Other[] {
    const [first] = tasks;
    const others: Other[] = [];
    if (first === undefined) {
      return others;
    }
    for (const graphTask of Object.values(this.context.taskGraph?.tasks ?? {})) {
      if (graphTask.target.target !== releasePublishTarget || this.received.has(graphTask.id)) {
        continue;
      }
      const project = this.projectOf(graphTask.target.project);
      const cargo = project === undefined ? undefined : cargoMetadataOf(project);
      if (cargo?.packageName === undefined) {
        continue;
      }
      const task = withProjectRoot(graphTask, project?.root);
      const same = tasks.find(
        (candidate) => this.sameDotenvSettings(candidate.task, task) === true,
      );
      const runner = same ?? first;
      const foreign = same === undefined ? this.dotenvComparison(first.task, task) : undefined;
      const workspaceRoot = realPath(join(this.root, dirname(cargo.workspaceManifest)));
      const report = this.reportOf(workspaceRoot, runner.env, runner.envKey);
      const folder = realPath(join(this.root, dirname(cargo.manifest)));
      const pkg = "failure" in report ? undefined : packageIn(report, folder);
      if ("failure" in report || pkg === undefined) {
        continue;
      }
      const other: Other = {
        id: graphTask.id,
        label: labelOf(graphTask),
        task,
        crate: this.crateOf(pkg, workspaceRoot, report),
        env: runner.env,
        envKey: runner.envKey,
        dryRun: runner.dryRun,
        head: [],
        start: Date.now(),
        ...(foreign === undefined ? {} : { foreign }),
      };
      others.push(other);
      this.othersByFolder.set(other.crate.folder, other);
    }
    return others;
  }

  private ownRunner(dependency: Crate, task: Prepared): Runner | { failure: string } {
    const own = this.byFolder.get(dependency.folder) ?? this.othersByFolder.get(dependency.folder);
    if (own !== undefined && (own as Other).foreign === undefined) {
      return own;
    }
    const project =
      dependency.project === undefined ? undefined : this.projectOf(dependency.project);
    if (dependency.project === undefined || !dependency.hasPublishTarget || project === undefined) {
      return task;
    }
    let dependencyTask: Task;
    if (own !== undefined) {
      dependencyTask = own.task;
    } else {
      const outside = this.taskOutsideRun(dependency, dependency.project, project, task);
      if ("failure" in outside) {
        return outside;
      }
      dependencyTask = outside.task;
    }
    if (this.sameDotenvSettings(task.task, dependencyTask) === true) {
      return task;
    }
    return {
      failure: `${task.label}: ${task.crate.name} depends on ${dependency.name}, which ${labelOf(dependencyTask)} publishes, and @convesoft/nx-rust cannot rebuild the environment of that task, because ${own === undefined ? "the run does not hand it to this" : "Nx runs it on its own, apart from this"} task, while ${this.dotenvComparison(task.task, dependencyTask)}. So it cannot establish where ${dependency.name} goes, and nothing was uploaded for ${task.crate.name}. Publish both in one nx release publish with batches, as it runs by default, or give the crates of one release the same Cargo settings, such as in the environment of the command or in .cargo/config.toml.`,
    };
  }

  private taskOutsideRun(
    dependency: Crate,
    projectName: string,
    project: {
      root: string;
      targets?: Record<string, { configurations?: Record<string, unknown> }>;
    },
    task: Prepared,
  ): { task: Task } | { failure: string } {
    const variant = (configuration: string | undefined): Task =>
      withProjectRoot(
        {
          id: `${projectName}:${releasePublishTarget}${configuration === undefined ? "" : `:${configuration}`}`,
          target: {
            project: projectName,
            target: releasePublishTarget,
            ...(configuration === undefined ? {} : { configuration }),
          },
          overrides: {},
          outputs: [],
          cache: false,
          parallelism: true,
        },
        project.root,
      );
    const graph = this.context.projectGraph;
    const fail = (reason: string) => ({
      failure: `${task.label}: ${task.crate.name} depends on ${dependency.name}, which ${projectName}:${releasePublishTarget} publishes outside this run, and ${reason}. So @convesoft/nx-rust cannot establish where ${dependency.name} goes, and nothing was uploaded for ${task.crate.name}.`,
    });
    if (graph === undefined) {
      return fail("Nx gave the task no project graph to tell that task's configuration");
    }
    const dependentTarget = this.projectOf(task.task.target.project)?.targets?.[
      releasePublishTarget
    ];
    const own = task.task.target.configuration;
    // A configuration taken from the dependent's own default may not have been passed on the CLI.
    const passed =
      own !== undefined && own !== dependentTarget?.defaultConfiguration ? own : undefined;
    let configuration: string | undefined;
    try {
      configuration = nxTaskConfiguration(
        this.root,
        graph,
        projectName,
        releasePublishTarget,
        passed,
      );
    } catch (error) {
      if (!(error instanceof TaskEnvironmentError)) {
        throw error;
      }
      return fail(`it cannot tell that task's configuration (${error.message})`);
    }
    const resolved = variant(configuration);
    const declared = Object.keys(project.targets?.[releasePublishTarget]?.configurations ?? {});
    const differing = [undefined, ...declared]
      .filter((other) => other !== configuration)
      .map(variant)
      .filter((other) => this.sameDotenvSettings(resolved, other) !== true);
    if (differing.length > 0) {
      return {
        failure: [
          `${task.label}: ${task.crate.name} depends on ${dependency.name}, which ${projectName}:${releasePublishTarget} publishes outside this run, and the configurations of that target give different Cargo settings, so @convesoft/nx-rust cannot tell with which of them ${dependency.name} was published, cannot establish where it went, and nothing was uploaded for ${task.crate.name}:`,
          ...differing.map((other) => `  ${this.dotenvComparison(resolved, other)}.`),
          `  Give every configuration of ${projectName}:${releasePublishTarget} the same Cargo settings, such as in the environment of the command or in .cargo/config.toml rather than in a dotenv file of one configuration, or publish ${dependency.name} and ${task.crate.name} in one nx release publish with batches.`,
        ].join("\n"),
      };
    }
    return { task: resolved };
  }

  private dotenvOf(task: Task): TaskDotenv | { failure: string } {
    return memo(this.dotenvs, task.id, () => {
      const graph = this.context.projectGraph;
      if (graph === undefined) {
        return { failure: "Nx gave the task no project graph" };
      }
      try {
        return readTaskDotenv(task, graph, this.root);
      } catch (error) {
        if (!(error instanceof TaskEnvironmentError)) {
          throw error;
        }
        return { failure: error.message };
      }
    });
  }

  private sameDotenvSettings(a: Task, b: Task): boolean | undefined {
    const first = this.dotenvOf(a);
    const second = this.dotenvOf(b);
    if ("failure" in first || "failure" in second) {
      return undefined;
    }
    return dotenvDifferences(dotenvSettings(first.raw), dotenvSettings(second.raw)).length === 0;
  }

  private dotenvComparison(a: Task, b: Task): string {
    const first = this.dotenvOf(a);
    const second = this.dotenvOf(b);
    if ("failure" in first || "failure" in second) {
      return `@convesoft/nx-rust cannot read their dotenv files to compare their Cargo settings (${"failure" in first ? first.failure : (second as { failure: string }).failure})`;
    }
    const names = dotenvDifferences(dotenvSettings(first.raw), dotenvSettings(second.raw));
    const unique = [
      ...new Set(
        [first, second].flatMap((dotenv) =>
          names.flatMap((name) => {
            const file = dotenv.origin.get(name);
            return file === undefined ? [] : [file];
          }),
        ),
      ),
    ];
    return `the dotenv files that Nx loads for ${configuredLabel(a)} and ${configuredLabel(b)} give different values to ${formatList(names)}${unique.length === 0 ? "" : ` (${unique.join(", ")})`}`;
  }

  private targetOf(crate: Crate, task: Runner): Promise<Target> {
    return memo(this.targets, `${crate.folder}\u0000${task.envKey}`, () =>
      this.findTarget(crate, task),
    );
  }

  private async findTarget(crate: Crate, task: Runner): Promise<Target> {
    const list = crate.publish;
    const listText = list === null ? "" : JSON.stringify(list);
    const named = task.env.CARGO_REGISTRY_DEFAULT;
    if (named !== undefined && named !== "") {
      if (list !== null && !list.includes(named)) {
        return {
          kind: "unknown",
          reason: `CARGO_REGISTRY_DEFAULT names the registry \`${named}\`, which the publish list of ${crate.name} in ${relativePath(this.root, crate.manifest)}, ${listText}, leaves out, so cargo would refuse to publish it, and in a call with other crates the whole call. Nothing was uploaded for ${crate.name}. Add "${named}" to the list, or publish ${crate.name} in a run with CARGO_REGISTRY_DEFAULT set to an entry of the list, or without it.`,
        };
      }
      const dotenv = this.dotenvOf(task.task);
      const file = "failure" in dotenv ? undefined : dotenv.origin.get("CARGO_REGISTRY_DEFAULT");
      const fromFile =
        file !== undefined && !("failure" in dotenv) && dotenv.raw.CARGO_REGISTRY_DEFAULT === named;
      return {
        kind: "registry",
        registry: registryNamed(named),
        source: `which CARGO_REGISTRY_DEFAULT chooses in the environment of ${task.label}${fromFile ? `, set by ${file}` : ""}`,
      };
    }
    // One probe per workspace, environment and publish list.
    const probeKey = [crate.workspaceRoot, task.envKey, listText].join("\u0000");
    const result = await memo(this.probes, probeKey, () => this.probe(crate, task));
    return result.kind === "unknown"
      ? { kind: "unknown", reason: result.reason.split("{crate}").join(crate.name) }
      : result;
  }

  private async probe(crate: Crate, task: Runner): Promise<Target> {
    const cwd = crate.workspaceRoot;
    const list = crate.publish;
    await this.run.announce?.(task.label, { args: probeArguments(crate.name), cwd });
    const result = await probeRegistry(crate.name, cwd, task.env);
    if (result.kind === "failed" || refusedPublishList(result.output)) {
      return {
        kind: "unknown",
        reason: [
          `cargo could not tell which registry it would publish {crate} to, so @convesoft/nx-rust does not publish it, and nothing was uploaded for it. \`cargo publish --dry-run --no-verify --locked -p ${crate.name}\`, run in ${folderLabel(this.root, cwd)}, printed:`,
          result.output.trimEnd(),
          refusedReplacedCratesIo(result.output)
            ? replacedCratesIoAdvice("{crate}")
            : `Choose the registry as for plain cargo publish: set \`publish = ["<name>"]\` in the crate's Cargo.toml, \`registry.default\` in .cargo/config.toml, or CARGO_REGISTRY_DEFAULT=<name> for one run.`,
        ].join("\n"),
      };
    }
    const shown = result.shown;
    const registry = registryFromProbe(list, shown);
    if (registry !== undefined) {
      return {
        kind: "registry",
        registry,
        source:
          list !== null && list.length === 1
            ? `which the publish list of ${crate.name} in ${relativePath(this.root, crate.manifest)} chooses`
            : `which cargo chooses for it in the folder ${relativePath(this.root, cwd)}, by registry.default in its Cargo configuration${list === null ? "" : ` from the publish list of ${crate.name}`}`,
      };
    }
    if (list !== null && list.length > 1) {
      return {
        kind: "unknown",
        reason: `the publish list of {crate} in ${relativePath(this.root, crate.manifest)}, ${JSON.stringify(list)}, holds several registries, and cargo showed ${shownLabel(shown)} for the registry it would publish to, which no entry of the list names, so @convesoft/nx-rust cannot tell which registry that is and publishes nothing for {crate}. Configure each registry under one name, the same in every Cargo workspace and without a source replacement, and choose the entry with registry.default in .cargo/config.toml or with CARGO_REGISTRY_DEFAULT.`,
      };
    }
    return {
      kind: "unknown",
      reason: `cargo showed ${shownLabel(shown)} for the registry it would publish {crate} to, which names no registry, so @convesoft/nx-rust publishes nothing for {crate}. Configure the registry under one name, without a source replacement, and publish online.`,
    };
  }

  private async lookupVersion(
    crate: Crate,
    registry: Registry,
    task: Runner,
    label = task.label,
  ): Promise<Lookup> {
    const key = [crate.folder, crate.version, registryKey(registry), task.envKey].join("\u0000");
    if (this.found.has(key)) {
      return { kind: "found" };
    }
    await this.run.announce?.(label, {
      args: lookupArguments(crate.name, crate.version, registry),
      cwd: crate.workspaceRoot,
    });
    const result = await lookUp(crate.name, crate.version, registry, crate.workspaceRoot, task.env);
    if (result.kind === "found") {
      this.found.add(key);
    }
    return result;
  }
}

function publishedElsewhere(
  task: Prepared,
  link: DependencyLink,
  established: { target: Registry; source: string },
  own: Runner,
): string | undefined {
  const { dependency, points } = link;
  const { target } = established;
  const sameWorkspace = dependency.workspaceRoot === task.crate.workspaceRoot;
  const differing = settingDifferences(task.env, own.env, ["CARGO_REGISTRY_DEFAULT"]);
  if (points.kind === "crates-io" && target.kind === "crates-io") {
    return undefined;
  }
  let reason: string;
  if (points.kind === "named" && target.kind === "named") {
    if (sameWorkspace && points.name === target.name && differing.length === 0) {
      return undefined;
    }
    const variable = indexVariable(target.name);
    const index = own.env[variable];
    if (index !== undefined && index.replace(/\/$/, "") === points.index.replace(/\/$/, "")) {
      return undefined;
    }
    const where = own.envKey === task.envKey ? "" : `in the environment of ${own.label}, `;
    reason = !sameWorkspace
      ? `the two crates lie in different Cargo workspaces, whose configuration files can give one name different indexes, and ${where}${variable} ${index === undefined ? "is not set" : `gives ${index}`} where the entry's index is ${points.index}`
      : points.name === target.name
        ? `${task.label} and ${own.label} run with different Cargo settings, ${formatList(differing)}, with which one name can stand for different indexes, and ${where}${variable} ${index === undefined ? "is not set" : `gives ${index}`} where the entry's index is ${points.index}`
        : `the entry names \`${points.name}\`, not \`${target.name}\`, and ${where}${variable} does not give \`${target.name}\` the index that \`${points.name}\` has (${points.index})`;
  } else if (points.kind === "crates-io") {
    reason =
      "the entry has no `registry` key, so the published crate would depend on crates.io's crate of that name, also where the Cargo configuration replaces crates.io";
  } else {
    reason = `the entry names \`${points.name}\``;
  }
  const pointsLabel = registryLabel(points);
  const remedies =
    target.kind === "crates-io"
      ? ["remove the `registry` key from that entry, so that it points to crates.io"]
      : [
          `add \`registry = "${target.name}"\` to that entry, or correct it to name \`${target.name}\``,
          "configure each registry's index under one name",
          ...(sameWorkspace
            ? []
            : [
                `because ${dependency.name} lies in another Cargo workspace, give the registry's index in the environment as ${indexVariable(target.name)}, so that it is the same for every workspace, or keep both crates in one Cargo workspace`,
              ]),
        ];
  if (own.envKey !== task.envKey) {
    remedies.push(
      "give the crates of one release the same Cargo settings, such as in the environment of the command or in .cargo/config.toml, rather than in a dotenv file of one crate",
    );
  }
  return [
    `${task.label}: ${task.crate.name} depends on ${dependency.name} through the entry in ${link.entryManifest}, which points to ${pointsLabel}, while ${dependency.name} is published to ${registryLabel(target)}, ${established.source}, and @convesoft/nx-rust cannot establish that these are one registry: ${reason}. Nothing was uploaded for ${task.crate.name}: cargo would publish it with a dependency on the crate of that name in ${pointsLabel}.`,
    `  To publish it, ${semicolonList(remedies)}.`,
  ].join("\n");
}

// @mara implements ADR-PUBLISH-REGISTRY-OPTION
function registryOptionMessage(label: string, value: unknown, task: Task): string {
  const source = passedToCommand(task, "registry", value)
    ? `${label}: the option \`registry\` (${valueText(value)}) was passed to \`nx release publish\`, and nx-rust does not map it to a Cargo registry. Nothing was published.`
    : [
        `${label}: the option \`registry\` (${valueText(value)}) comes from the workspace's configuration, and nx-rust does not map it to a Cargo registry. Nothing was published.`,
        `  Run \`nx show target ${label} --json\` and look under \`sourceMap\` for the file and entry. An entry of \`targetDefaults\` keyed by \`${releasePublishTarget}\` and written for npm reaches crates as well, unless it has a \`filter\` or nx.json has the empty entry keyed by "${releasePublishExecutor}" that \`nx add @convesoft/nx-rust\` adds; an entry keyed by "@nx/js:release-publish" reaches npm packages only.`,
      ].join("\n");
  return [
    source,
    `  Cargo chooses the registry itself: set \`publish = ["<name>"]\` in the crate's Cargo.toml or \`registry.default\` in .cargo/config.toml, or run \`CARGO_REGISTRY_DEFAULT=<name> nx release publish\` for one run. Dependencies on crates of this repository then need \`registry = "<name>"\` in their entries.`,
    "  To give npm packages alone a registry, publish them in a run of their own (`nx release publish --groups <group> --registry <url>`) or set it in .npmrc.",
  ].join("\n");
}

function npmOptionLine(label: string, name: string, value: unknown, task: Task): string {
  const source = passedToCommand(task, name, value)
    ? "passed to `nx release publish`"
    : `which comes from the workspace's configuration (run \`nx show target ${label} --json\` and look under \`sourceMap\`)`;
  return `${label}: ignoring option \`${name}\` (${valueText(value)}), ${source}: it is npm's, and cargo publish has no ${npmOptions[name]}. Nothing changes for crates; to give it to npm packages alone, publish them in a run of their own.`;
}

function notVerifiedMessage(task: Prepared, dependency: Crate, dependencyTask: string): string {
  return `${task.label}: ${task.crate.name} ${task.crate.version} was not verified, because it needs ${dependency.name} ${dependency.version}, which ${dependencyTask} would publish in another cargo call, and a dry run of one cargo call cannot verify a crate against a version that another call would publish. Nothing was uploaded. The real nx release publish checks before the upload that ${dependency.name} ${dependency.version} is in the registry.`;
}

function refusedDependencyMessage(task: Prepared, dependency: Crate, refused: string): string {
  return `${task.label}: ${task.crate.name} needs ${dependency.name} ${dependency.version}, which ${refused} would publish, and that task failed in this run, so @convesoft/nx-rust can tell neither where ${dependency.name} goes nor whether it is there, does not publish ${task.crate.name}, and nothing was uploaded for it. Correct what ${refused} reports and run nx release publish again.`;
}

function publishFirstMessage(
  task: Prepared,
  dependency: Crate,
  registry: Registry,
  failed: Prepared | undefined,
): string {
  const head = `${task.label}: ${task.crate.name} needs ${dependency.name} ${dependency.version}, which is not in ${registryLabel(registry)} yet${failed === undefined ? "" : `, because ${failed.label} failed in this run`}, so @convesoft/nx-rust does not publish ${task.crate.name}, and nothing was uploaded for it: cargo would publish it against an older version of ${dependency.name} that its requirement accepts.`;
  if (dependency.hack) {
    return `${head} ${dependency.name} is the hack crate of cargo-hakari, which @convesoft/nx-rust never publishes: publish its stub ${dependency.name} ${dependency.version} to ${registryLabel(registry)} once yourself, as ${hakariPublishing} describes, and run nx release publish again.`;
  }
  return `${head} Publish ${dependency.name} first: in the same nx release publish, which publishes a dependency's Cargo workspace and release group first, or by running ${dependency.project === undefined ? `the publishing of ${dependency.name}` : `${dependency.project}:${releasePublishTarget}`} before this task.`;
}

// @mara implements REQ-RELEASE
function unpublishedMessage(
  task: { label: string; crate: { name: string } },
  link: DependencyLink,
  manifest: string,
): string | undefined {
  const { dependency, points } = link;
  const list = dependency.publish;
  if (list === null) {
    return undefined;
  }
  const crate = task.crate.name;
  if (points.kind === "named" && points.name === "") {
    return [
      `${task.label}: ${crate} depends on ${dependency.name} through the entry in ${link.entryManifest}, which points to the registry with the index ${points.index}, and @convesoft/nx-rust finds no \`registry\` key in that entry, so it cannot establish whether the publish list of ${dependency.name} in ${manifest}, ${JSON.stringify(list)}, holds that registry. Nothing was uploaded for ${crate}.`,
      `  To publish it, name the registry in that entry with \`registry = "<name>"\`, by a name that the publish list of ${dependency.name} holds.`,
    ].join("\n");
  }
  const name = points.kind === "crates-io" ? "crates-io" : points.name;
  if (list.includes(name)) {
    return undefined;
  }
  const pointsLabel = registryLabel(points);
  const why =
    list.length === 0
      ? `${manifest} sets \`publish = false\``
      : `its publish list in ${manifest}, ${JSON.stringify(list)}, does not hold \`${name}\``;
  const remedies = [
    list.length === 0
      ? `publish ${dependency.name} to ${pointsLabel} as well, by removing \`publish = false\` from its manifest`
      : `publish ${dependency.name} to ${pointsLabel} as well, by adding "${name}" to its publish list`,
    ...(list.length === 0
      ? []
      : [
          `name in that entry, with its \`registry\` key, a registry that the publish list of ${dependency.name} holds, ${formatList(
            list.map((entry) => `\`${entry}\``),
            "or",
          )}`,
        ]),
    `make ${dependency.name} no normal or build dependency of ${crate}`,
  ];
  return [
    `${task.label}: ${crate} depends on ${dependency.name} through the entry in ${link.entryManifest}, which points to ${pointsLabel}, and ${dependency.name} is not published there: ${why}. Nothing was uploaded for ${crate}: cargo would package it for ${pointsLabel} with a dependency on ${dependency.name}, which fails to resolve there or resolves to an unrelated crate of that name.`,
    `  To publish it, ${semicolonList(remedies, "or")}.`,
    ...(dependency.hack
      ? [
          `  ${dependency.name} is the hack crate of cargo-hakari, which @convesoft/nx-rust never publishes. cargo-hakari offers two ways: publish a stub of the hack crate once under a name of your own and without \`publish = false\`, after which ${crate} publishes normally; or publish ${crate} with \`cargo hakari publish -p ${crate}\` outside Nx, which takes the dependency out for the upload. See ${hakariPublishing}.`,
        ]
      : []),
  ].join("\n");
}

function replacedCratesIoAdvice(crate: string): string {
  return `The Cargo configuration replaces crates.io, such as with a mirror, so @convesoft/nx-rust cannot establish that its checks ask crates.io, where cargo would upload ${crate}. Publish ${crate} to crates.io from a job whose Cargo configuration does not replace crates.io, or publish it to another registry with \`publish = ["<name>"]\`, registry.default or CARGO_REGISTRY_DEFAULT.`;
}

function lookupFailure(
  task: Prepared,
  crate: Crate,
  registry: Registry,
  lookup: Lookup,
  folder: string,
): string {
  if (lookup.kind === "failed") {
    return [
      `${task.label}: \`${lookup.command}\`, run in ${folder}, failed, so @convesoft/nx-rust cannot tell whether ${crate.name} ${crate.version} is in ${registryLabel(registry)}, and nothing was uploaded for ${task.crate.name}. Make sure that the registry can be reached and run nx release publish again. cargo printed:`,
      lookup.output.trimEnd(),
    ].join("\n");
  }
  if (lookup.kind !== "unestablished") {
    return `${task.label}: the lookup of ${crate.name} ${crate.version} in ${registryLabel(registry)} gave no answer.`;
  }
  const head = `${task.label}: \`${lookup.command}\`, run in ${folder}, showed ${lookup.shown} in place of ${registryLabel(registry)}, so @convesoft/nx-rust cannot tell which registry it asked about ${crate.name} ${crate.version}, and nothing was uploaded for ${task.crate.name}.`;
  if (registry.kind === "crates-io" && lookup.shown !== "no line that starts with Updating") {
    return [head, `  ${replacedCratesIoAdvice(crate.name)}`].join("\n");
  }
  return [
    head,
    `  Configure each registry under one name, the same in every Cargo workspace, without a source replacement for the registry you publish to, and publish online: offline, as with CARGO_NET_OFFLINE=true or net.offline, cargo does not show which registry it asked, and it refuses to publish anyway.`,
  ].join("\n");
}

function orderCalls<T extends { tasks: Prepared[] }>(
  calls: readonly T[],
  dependencies: (task: Prepared) => string[],
): T[] {
  const callOf = new Map<string, T>();
  for (const call of calls) {
    for (const task of call.tasks) {
      callOf.set(task.crate.folder, call);
    }
  }
  const after = new Map<T, Set<T>>(
    calls.map((call) => [
      call,
      new Set(
        call.tasks
          .flatMap((task) => dependencies(task))
          .map((folder) => callOf.get(folder))
          .filter((other): other is T => other !== undefined && other !== call),
      ),
    ]),
  );
  const ordered: T[] = [];
  const remaining = [...calls];
  while (remaining.length > 0) {
    const index = remaining.findIndex((call) =>
      [...(after.get(call) ?? [])].every((other) => ordered.includes(other)),
    );
    ordered.push(...remaining.splice(index === -1 ? 0 : index, 1));
  }
  return ordered;
}

function packageIn(report: CargoMetadata, folder: string): CargoPackage | undefined {
  return report.packages.find((candidate) => realPath(dirname(candidate.manifest_path)) === folder);
}

function dependencyFolders(crate: Crate): string[] {
  return crate.dependencies
    .filter(
      (dependency) =>
        (dependency.kind === null || dependency.kind === "build") &&
        dependency.path !== undefined &&
        dependency.req !== "*",
    )
    .map((dependency) => realPath(dependency.path as string));
}

// Match by kind, key and folder (ignoring platform spelling); prefer entries with version + registry.
function matchingEntry(
  entries: readonly MemberEntry[],
  dependency: CargoDependency,
  folder: string,
): MemberEntry | undefined {
  const kind = dependency.kind === "build" ? "build" : "normal";
  const key = dependency.rename ?? dependency.name;
  const matching = entries.filter(
    (entry) => entry.kind === kind && entry.key === key && entry.folder === folder,
  );
  return (
    matching.find((entry) => entry.requirement !== undefined && entry.registry !== undefined) ??
    matching.find((entry) => entry.requirement !== undefined) ??
    matching[0]
  );
}

function relativePath(root: string, path: string): string {
  const rel = relative(realPath(root), realPath(path));
  return rel === "" ? "." : rel.split(sep).join("/");
}

function folderLabel(root: string, folder: string): string {
  return `the folder ${relativePath(root, folder)}`;
}

function environmentKey(env: NodeJS.ProcessEnv): string {
  return JSON.stringify(
    Object.entries(env)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .sort(([a], [b]) => compareText(a, b)),
  );
}

function withProjectRoot(task: Task, root: string | undefined): Task {
  return task.projectRoot === undefined && root !== undefined
    ? { ...task, projectRoot: root }
    : task;
}

function contextOf(task: Task, context: ExecutorContext): ExecutorContext {
  const { project, target, configuration } = task.target;
  return {
    ...context,
    projectName: project,
    targetName: target,
    ...(configuration === undefined ? {} : { configurationName: configuration }),
    target: context.projectsConfigurations?.projects?.[project]?.targets?.[target],
  };
}

function configuredOptions(context: ExecutorContext): Record<string, unknown> {
  const configuration = context.configurationName;
  return {
    ...context.target?.options,
    ...(configuration ? context.target?.configurations?.[configuration] : undefined),
  };
}

function indexVariable(name: string): string {
  return `CARGO_REGISTRIES_${name.toUpperCase().replace(/-/g, "_")}_INDEX`;
}

function indented(message: string): string {
  return message
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

function configuredLabel(task: Task): string {
  return `${labelOf(task)}${task.target.configuration === undefined ? "" : `:${task.target.configuration}`}`;
}

function memo<K, V>(map: Map<K, V>, key: K, compute: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = compute();
    map.set(key, value);
  }
  return value;
}

function labelOf(task: Task): string {
  return `${task.target.project}:${task.target.target}`;
}

function passedToCommand(task: Task, name: string, value: unknown): boolean {
  const overrides: Record<string, unknown> | undefined = task.overrides;
  return (
    overrides !== undefined &&
    Object.prototype.hasOwnProperty.call(overrides, name) &&
    isDeepStrictEqual(overrides[name], value)
  );
}

function valueText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function semicolonList(items: readonly string[], word: "and" | "or" = "and"): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join("; ")}; ${word} ${items[items.length - 1]}`;
}
