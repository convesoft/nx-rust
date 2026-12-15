import {
  type CargoDirectories,
  DirectoryReportError,
  directoryVariableNames,
  directoryVariables,
  reportedDirectories,
} from "../cargo/directories";
import type { CargoPackage } from "../cargo/metadata";
import { memberPackages, PackageSpecReportError } from "../cargo/package-specs";
import { checkTaskCargo, UnsupportedCargoError } from "../compatibility/cargo-version";
import { physicalPath, repositoryFolder } from "../graph/real-path";
import type { TargetCargoMetadata } from "../graph/targets";
import { wasmTriple } from "../graph/wasm";
import { describeFolder } from "../tools/optional-tools";
import type { CargoInvocation } from "./cargo-invocation";
import {
  type CargoStep,
  cargoSteps,
  type CrateSelection,
  type SelectingRunner,
  selectsBySpecification,
} from "./command";
import type { GroupSelection } from "./groups";
import type { BuildInputCheck } from "./input-check";
import { runnerCommand } from "./runner-script";
import type { PreparedTask } from "./task";
import { type DigestStep, TaskError } from "./task-guards";

export interface GroupInvocation extends CargoInvocation {
  steps: CargoStep[];
  /** For staged commands, `args` without staging flags (used by `napi-build` type folder / `cargo tree`). */
  unstagedArgs?: string[];
  workspaceMembers?: CargoPackage[];
  affectedMembers?: CargoPackage[];
  runner?: string[];
  crate?: CrateSelection;
  package?: CargoPackage;
  digests?: DigestStep;
  inputCheck?: BuildInputCheck;
  directories?: CargoDirectories;
}

// Queries Cargo directories and package ID specifications once per group and builds shared commands.
// @mara implements REQ-INFERRED-TARGETS
// @mara implements REQ-CACHE-OUTPUTS
// @mara implements REQ-BATCHING
// @mara implements REQ-STABLE-FEATURES
export function groupInvocations(
  tasks: readonly PreparedTask[],
  root: string,
  selection: GroupSelection = { kind: "crates" },
): (GroupInvocation | string)[] {
  const [first] = tasks;
  if (first === undefined) return [];
  const { cwd, env, workspaceRoot, target } = first;
  // Query directories before package specs to preserve single-task check order.
  const directories: CargoDirectories | DirectoryReportError | undefined = tasks.some(
    (task) =>
      task.artifactCheck !== undefined || task.records !== undefined || task.napi !== undefined,
  )
    ? directoryReport(cwd, env)
    : undefined;
  let specs: SpecReport | undefined;
  try {
    if (selectsBySpecification(target) && tasks.some((task) => task.crate !== undefined)) {
      specs = memberPackages(cwd, env);
    } else {
      checkTaskCargo(cwd, env);
    }
  } catch (error) {
    if (error instanceof UnsupportedCargoError) {
      return tasks.map(({ task }) => `${task}: ${error.messageFor("this workspace")}`);
    }
    if (!(error instanceof PackageSpecReportError)) throw error;
    specs = error;
  }
  const finished = tasks.map(
    (
      task,
    ):
      | { crate?: CrateSelection; package?: CargoPackage; directories?: CargoDirectories }
      | string => {
      try {
        const reached =
          directories instanceof DirectoryReportError
            ? directoryFailure(task.task, directories)
            : directories;
        if (task.napi !== undefined && reached === undefined) {
          throw new TaskError(`${task.task}: cargo reported no directories for this napi-build.`);
        }
        if (task.artifactCheck !== undefined && reached !== undefined) {
          checkArtifactDirectory(task.task, task.artifactCheck, cwd, root, env, reached);
        }
        const pkg =
          task.crate === undefined || !selectsBySpecification(task.target)
            ? undefined
            : packageSpec(task.task, task.crate, workspaceRoot, specs);
        const crate: CrateSelection | undefined =
          task.crate === undefined
            ? undefined
            : { name: task.crate, ...(pkg === undefined ? {} : { spec: pkg.id }) };
        return {
          ...(crate === undefined ? {} : { crate }),
          ...(pkg === undefined ? {} : { package: pkg }),
          ...(reached === undefined ? {} : { directories: reached }),
        };
      } catch (error) {
        if (error instanceof TaskError) return error.message;
        throw error;
      }
    },
  );
  const crates = finished.flatMap((entry) =>
    typeof entry === "string" || entry.crate === undefined ? [] : [entry.crate],
  );
  const workspace = selection.kind === "workspace";
  const runner: SelectingRunner | undefined =
    workspace && target === "test" && first.testRunner !== "nextest"
      ? { host: selection.host ?? "", command: runnerCommand() }
      : undefined;
  if (runner !== undefined && runner.host === "") {
    throw new Error("A test group that selects the whole workspace needs the host's triple.");
  }
  const allMembers = specs instanceof Map ? [...specs.values()] : undefined;
  const workspaceMembers = workspace ? allMembers : undefined;
  const affectedMembers = tasks.some((t) => t.testMode?.selects === true) ? allMembers : undefined;
  return tasks.map((task, index) => {
    const entry = finished[index];
    if (typeof entry === "string") return entry;
    const steps = cargoSteps(
      {
        target: task.target,
        ...(crates.length === 0 ? {} : { crates }),
        locked: task.locked,
        binaryArguments: task.binaryArguments,
        workspace,
        ...(task.testRunner === undefined ? {} : { testRunner: task.testRunner }),
        workspaceUnification: task.featureUnification === "cargo",
      },
      task.options,
      runner,
    );
    const inputCheck: BuildInputCheck | undefined =
      task.records !== undefined &&
      task.crate !== undefined &&
      task.manifest !== undefined &&
      entry.directories !== undefined
        ? {
            task: task.task,
            crate: task.crate,
            manifest: task.manifest,
            // `wasm-build` compiles `--lib` for `wasmTriple` and emits no binary records.
            records:
              task.target === "wasm-build" ? { ...task.records, binaries: [] } : task.records,
            directories: entry.directories,
            selection:
              task.target === "wasm-build"
                ? { ...task.options, targetTriple: wasmTriple }
                : task.options,
            env,
            cwd,
          }
        : undefined;
    return {
      args: steps[0].args,
      steps,
      cwd,
      ...(workspaceMembers === undefined ? {} : { workspaceMembers }),
      ...(affectedMembers === undefined ? {} : { affectedMembers }),
      ...(runner === undefined ? {} : { runner: [...runner.command] }),
      ...(entry.crate === undefined ? {} : { crate: entry.crate }),
      ...(entry.package === undefined ? {} : { package: entry.package }),
      ...(task.digests === undefined ? {} : { digests: task.digests }),
      ...(inputCheck === undefined ? {} : { inputCheck }),
      ...(task.napi !== undefined && entry.directories !== undefined
        ? { directories: entry.directories }
        : {}),
    };
  });
}

type SpecReport = Map<string, CargoPackage> | PackageSpecReportError;

function directoryReport(
  cwd: string,
  env: NodeJS.ProcessEnv,
): CargoDirectories | DirectoryReportError {
  try {
    const reported = reportedDirectories(cwd, env);
    return { artifact: physicalPath(reported.artifact), build: physicalPath(reported.build) };
  } catch (error) {
    if (error instanceof DirectoryReportError) return error;
    throw error;
  }
}

// @mara implements REQ-DIAGNOSTICS
function packageSpec(
  task: string,
  packageName: string,
  workspaceRoot: string,
  specs: SpecReport | undefined,
): CargoPackage {
  if (!(specs instanceof Map)) {
    const failure: PackageSpecReportError =
      specs ?? new PackageSpecReportError("no report was asked for", "");
    const stderr = failure.stderr.trim();
    throw new TaskError(
      [
        `${task}: \`cargo metadata\` could not list the members of the Cargo workspace for this task, so @convesoft/nx-rust cannot name the crate ${packageName} to cargo: ${failure.message}.`,
        ...(stderr === "" ? [] : [stderr]),
        "The task does not run, so that Nx stores no result for it. Correct what cargo reports, such as a manifest or a configuration file that it cannot read, and run the task again.",
      ].join("\n"),
    );
  }
  const spec = specs.get(packageName);
  if (spec === undefined) {
    throw new TaskError(
      [
        `${task}: the Cargo workspace in ${describeFolder(workspaceRoot)} has no member named ${packageName} any more, while the project graph still has the crate, so the graph is out of date. The task does not run, so that Nx stores no result for it.`,
        "Run `nx reset`, or stop the daemon with `nx daemon --stop`, and run the task again.",
      ].join("\n"),
    );
  }
  return spec;
}

// @mara implements REQ-BUILD-INPUT-CHECK
function taskDirectories(task: string, cwd: string, env: NodeJS.ProcessEnv): CargoDirectories {
  const report = directoryReport(cwd, env);
  return report instanceof DirectoryReportError ? directoryFailure(task, report) : report;
}

function directoryFailure(task: string, error: DirectoryReportError): never {
  const stderr = error.stderr.trim();
  throw new TaskError(
    [
      `${task}: \`cargo metadata\` could not report Cargo's directories for this task, so @convesoft/nx-rust cannot tell where cargo puts its files: ${error.message}.`,
      ...(stderr === "" ? [] : [stderr]),
      "The task does not run, so that Nx stores no result for it. Correct what cargo reports, such as a manifest or a configuration file that it cannot read, and run the task again.",
    ].join("\n"),
  );
}

// Fails cached `build`/`doc` when Cargo's artifact directory differs from the graph's cached outputs,
// distinguishing out-of-date daemon config from task-level dotenv env overrides.
function checkArtifactDirectory(
  task: string,
  metadata: TargetCargoMetadata,
  cwd: string,
  root: string,
  env: NodeJS.ProcessEnv,
  directories: CargoDirectories,
): void {
  const named = metadata.artifactDirectory as string;
  const now = repositoryFolder(directories.artifact, root);
  if (now.inside && now.path === named) return;
  const end = "The task does not run, so that Nx stores no result for it.";
  const graphVariables = metadata.directoryVariables ?? {};
  const taskVariables = directoryVariables(env);
  const moved = directoryVariableNames.filter(
    (name) => taskVariables[name] !== graphVariables[name],
  );
  const graphEnv: NodeJS.ProcessEnv = { ...env };
  for (const name of directoryVariableNames) {
    if (graphVariables[name] === undefined) delete graphEnv[name];
    else graphEnv[name] = graphVariables[name];
  }
  const byVariables =
    moved.length === 0
      ? undefined
      : repositoryFolder(taskDirectories(task, cwd, graphEnv).artifact, root);
  if (byVariables === undefined || !byVariables.inside || byVariables.path !== named) {
    throw new TaskError(
      [
        `${task}: Cargo's configuration has changed since Nx created the project graph: cargo now puts the artifacts of this run in ${now.path}${now.inside ? "" : ", outside the repository"}, while the outputs of the cached ${metadata.target} name the artifact directory ${named}.`,
        `Nx does not watch a configuration file outside the repository, such as the Cargo home's, so the graph that the Nx daemon keeps is out of date. ${end} Run \`nx reset\`, or stop the daemon with \`nx daemon --stop\`, and run the task again.`,
      ].join("\n"),
    );
  }
  const shown = (value: string | undefined) =>
    value === undefined ? "unset" : JSON.stringify(value);
  const variables = moved
    .map(
      (name) =>
        `${name} is ${shown(taskVariables[name])} in the task's environment and was ${shown(graphVariables[name])} when Nx created the graph`,
    )
    .join(", and ");
  throw new TaskError(
    [
      `${task}: cargo puts the artifacts of this run of the cached ${metadata.target} in ${now.path}${now.inside ? "" : ", outside the repository"}, but its outputs name the artifact directory ${named}: ${variables}.`,
      `A variable that only a dotenv file of the task sets, such as a .env file in the crate's or the workspace's folder or a root .env.build, .env.doc or .env.<configuration>, is unknown when Nx creates the graph. ${end} Set the variable in the environment of the nx command or in the repository's root .env file, or set the folder as build.target-dir in a .cargo/config.toml of the workspace instead.`,
    ].join("\n"),
  );
}
