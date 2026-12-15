import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, type Stats } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ExecutorContext } from "@nx/devkit";
import { type CargoDirectories, DirectoryReportError } from "../cargo/directories";
import { hostTriple } from "../cargo/host-triple";
import { errorCode, messageOf } from "../common";
import type { MatchGlobPaths } from "../compatibility/nx-bridge";
import { isWasmArtifact } from "../graph/artifact-names";
import { finalFileNames } from "../graph/outputs";
import { leavesFolder, physicalPath, toPosix } from "../graph/real-path";
import { testReplacesExecutables } from "../graph/targets";
import { buildOutputs } from "./build-outputs";
import { callTriples, profileFolder } from "./build-records";
import type { GroupMember } from "./group-run";
import type { GroupSelection } from "./groups";
import {
  createStage,
  moveStagedFiles,
  pathInStage,
  physicalDirectories,
  removeStage,
  type Stage,
  StageError,
} from "./stage";

export interface KeptCandidate {
  path: string;
  owner: string;
}

export interface Keeping {
  stage?: Stage;
  files: KeptFile[];
}

export interface KeptFile extends KeptCandidate {
  staged: string;
  before: FileState;
  kept: FileState;
}

type FileState = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "mode">;
const statKeys = ["dev", "ino", "size", "mtimeMs", "mode"] as const;
const state = ({ dev, ino, size, mtimeMs, mode }: Stats): FileState => ({
  dev,
  ino,
  size,
  mtimeMs,
  mode,
});
const same = (a: FileState, b: FileState): boolean => statKeys.every((k) => a[k] === b[k]);

/** Identify cached build outputs that a `test` or `bench` batch group can relink and must preserve. */
// @mara implements ADR-TEST-AFTER-BUILD
export function filesToKeep(
  members: readonly GroupMember[],
  ids: readonly string[],
  selection: GroupSelection,
  context: ExecutorContext,
  match?: MatchGlobPaths,
  directoriesOf?: (cwd: string, env: NodeJS.ProcessEnv) => CargoDirectories,
): { files: KeptCandidate[]; directories?: CargoDirectories } | { problem: string } {
  const [first] = members;
  const target = first?.prepared.target;
  if (first === undefined || (target !== "test" && target !== "bench")) return { files: [] };
  const wholeWorkspace = selection.kind === "workspace";
  const projects = new Set(ids.map((id) => context.taskGraph?.tasks[id]?.target.project));
  const crates = (
    wholeWorkspace
      ? (first.invocation.workspaceMembers ?? [])
      : members.flatMap((m) => (m.invocation.package ? [m.invocation.package] : []))
  ).filter(
    target === "test"
      ? testReplacesExecutables
      : (pkg) => pkg.targets.some((t) => t.kind.includes("bin")),
  );
  if (crates.length === 0) return { files: [] };
  const own = new Set(ids);
  const builds = Object.values(context.taskGraph?.tasks ?? {}).flatMap((task) => {
    if (
      task.cache !== true ||
      own.has(task.id) ||
      (!wholeWorkspace && !projects.has(task.target.project))
    ) {
      return [];
    }
    const build = buildOutputs(task, context, match);
    return build ? [build] : [];
  });
  if (builds.length === 0) return { files: [] };
  let directories: CargoDirectories;
  try {
    directories = physicalDirectories(first.invocation.cwd, first.prepared.env, directoriesOf);
  } catch (error) {
    if (!(error instanceof DirectoryReportError)) throw error;
    return {
      problem: `could not get Cargo's directories for the group, to tell which files of the command's builds its cargo commands link again: ${error.message}`,
    };
  }
  const { options, env, cwd } = first.prepared;
  let picked = callTriples(options, env, cwd);
  // Expand `host-tuple` to the concrete host triple folder that a cached build stores.
  if (
    (picked.kind === "triples" && picked.triples.includes("host-tuple")) ||
    (picked.kind === "unnamed" && picked.value === "host-tuple")
  ) {
    const host =
      selection.kind === "workspace" && selection.host ? selection.host : hostTriple(cwd, env);
    if (host !== undefined) picked = callTriples(options, env, cwd, host);
  }
  const triples = picked.kind === "none" ? [""] : picked.kind === "triples" ? picked.triples : [];
  const profile = profileFolder(options.profile ?? (target === "bench" ? "bench" : undefined));
  const root = physicalPath(context.root);
  const files: KeptCandidate[] = [];
  const seen = new Set<string>();
  for (const crate of crates) {
    for (const triple of triples) {
      for (const name of finalFileNames(crate)) {
        if (isWasmArtifact(name)) continue;
        const path = join(directories.artifact, triple, profile, name);
        const inside = relative(root, path);
        if (seen.has(path) || leavesFolder(inside)) continue;
        seen.add(path);
        const candidate = toPosix(inside);
        for (const build of builds) {
          const matches = build.matches([candidate]);
          if ("problem" in matches) return matches;
          if (matches[0]) {
            files.push({ path, owner: build.owner });
            break;
          }
        }
      }
    }
  }
  return { files, directories };
}

/** Snapshot regular files into a stage via hard link (or clone copy fallback) before running commands. */
export function keepFiles(
  files: readonly KeptCandidate[],
  directories: CargoDirectories | undefined,
): { keeping: Keeping } | { problem: string } {
  const found: { file: KeptCandidate; stats: Stats }[] = [];
  for (const file of files) {
    try {
      const stats = lstatSync(file.path);
      if (stats.isFile()) found.push({ file, stats });
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      return {
        problem: `could not look at ${file.path}, which ${file.owner} stores: ${messageOf(error)}`,
      };
    }
  }
  if (found.length === 0 || directories === undefined) return { keeping: { files: [] } };
  let stage: Stage;
  try {
    stage = createStage(directories);
  } catch (error) {
    if (!(error instanceof StageError)) throw error;
    return {
      problem: `could not make a stage to keep the files of the command's builds in: ${error.message}`,
    };
  }
  const kept: KeptFile[] = [];
  for (const { file, stats } of found) {
    const staged = pathInStage(stage, file.path);
    try {
      if (staged === undefined) throw new Error("it lies outside the artifact directory");
      mkdirSync(dirname(staged), { recursive: true });
      try {
        linkSync(file.path, staged);
      } catch {
        copyFileSync(file.path, staged, constants.COPYFILE_FICLONE);
      }
      kept.push({ ...file, staged, before: state(stats), kept: state(lstatSync(staged)) });
    } catch (error) {
      removeStage(stage);
      return {
        problem: `could not keep ${file.path}, which ${file.owner} stores, in the stage ${stage.path}: ${messageOf(error)}`,
      };
    }
  }
  return { keeping: { stage, files: kept } };
}

/** Restore kept files that were replaced or removed while the group ran, then remove the stage. */
export function putBack(keeping: Keeping): { problems: string[]; warning?: string } {
  const { stage } = keeping;
  if (stage === undefined) return { problems: [] };
  const problems: string[] = [];
  for (const file of keeping.files) {
    try {
      // Cargo unlinks before relinking; if our hard-linked snapshot changed, the file was mutated in place.
      if (!same(state(lstatSync(file.staged)), file.kept)) {
        problems.push(
          `found that ${file.path}, which ${file.owner} stores, was written in place or had its permissions changed while the group's cargo commands ran, so that it could not keep the file as ${file.owner} left it`,
        );
        continue;
      }
      let current: Stats | undefined;
      try {
        current = lstatSync(file.path);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      if (current !== undefined && same(state(current), file.before)) continue;
      const moved = moveStagedFiles(stage, [
        { from: file.staged, to: file.path, packageId: file.owner },
      ]);
      for (const failures of moved.values()) {
        for (const failure of failures) {
          problems.push(`could not put back ${file.path}, which ${file.owner} stores: ${failure}`);
        }
      }
    } catch (error) {
      problems.push(
        `could not put back ${file.path}, which ${file.owner} stores, from ${file.staged}: ${messageOf(error)}`,
      );
    }
  }
  const warning = removeStage(stage);
  return warning === undefined ? { problems } : { problems, warning };
}
