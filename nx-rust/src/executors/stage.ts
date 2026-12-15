import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExecutorContext } from "@nx/devkit";
import { type CargoDirectories, reportedDirectories } from "../cargo/directories";
import { errorCode, messageOf, pushMap } from "../common";
import { literalSegment } from "../graph/nx-glob";
import { physicalPath, relativeInside } from "../graph/real-path";
import { belowOutput, buildOutputs, type BuildOutputs } from "./build-outputs";
import type { CargoArtifact } from "./cargo-output";
import type { GroupSelection } from "./groups";
import type { GroupInvocation } from "./task";

/** Folder inside the artifact directory holding per-command stages; removed by `cargo clean`. */
export const stageFolderName = ".nx-rust-stage";

const ownerFileName = ".nx-rust-owner";
const stageNamePattern = /^(\d+)-(\d+)$/;

export interface Stage {
  path: string;
  directories: CargoDirectories;
}

export interface StageOwner {
  pid: number;
  start: string | undefined;
}

export interface StagedFile {
  from: string;
  to: string;
  packageId: string;
}

export class StageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StageError";
  }
}

export function physicalDirectories(
  cwd: string,
  env: NodeJS.ProcessEnv,
  directoriesOf: (cwd: string, env: NodeJS.ProcessEnv) => CargoDirectories = reportedDirectories,
): CargoDirectories {
  const reported = directoriesOf(cwd, env);
  return { artifact: physicalPath(reported.artifact), build: physicalPath(reported.build) };
}

/** Redirect final artifacts to `stage` while keeping Cargo's build directory unchanged. */
// @mara implements REQ-CARGO-UNCHANGED
export function stageFlags(stage: Stage): string[] {
  let buildDir = "";
  for (const c of stage.directories.build) {
    const code = c.codePointAt(0) ?? 0;
    buildDir +=
      c === '"' || c === "\\"
        ? `\\${c}`
        : code < 0x20 || code === 0x7f
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : c;
  }
  return ["--target-dir", stage.path, "--config", `build.build-dir="${buildDir}"`];
}

let counter = 0;

/** Create an empty stage for this process after removing stages left by dead processes. */
// @mara implements REQ-BATCHING
export function createStage(
  directories: CargoDirectories,
  owner: StageOwner = { pid: process.pid, start: processStart(process.pid) },
  liveness: (pid: number) => StageOwner | "dead" = processState,
): Stage {
  const parent = join(directories.artifact, stageFolderName);
  removeStaleStages(parent, owner, liveness);
  try {
    mkdirSync(parent, { recursive: true });
  } catch (error) {
    throw new StageError(`could not make ${parent}: ${messageOf(error)}`);
  }
  for (;;) {
    const path = join(parent, `${owner.pid}-${counter++}`);
    if (!makeFolder(path, owner)) continue;
    try {
      writeFileSync(join(path, ownerFileName), `${JSON.stringify(owner)}\n`);
    } catch (error) {
      rmSync(path, { recursive: true, force: true });
      throw new StageError(`could not mark the stage ${path}: ${messageOf(error)}`);
    }
    return { path, directories };
  }
}

export function removeStage(stage: Stage): string | undefined {
  if (
    dirname(stage.path) !== join(stage.directories.artifact, stageFolderName) ||
    !stageNamePattern.test(basename(stage.path))
  ) {
    return `@convesoft/nx-rust did not remove ${stage.path}, which is no stage of ${stage.directories.artifact}`;
  }
  try {
    rmSync(stage.path, { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return `@convesoft/nx-rust could not remove the stage ${stage.path}: ${messageOf(error)}`;
  }
}

function removeStaleStages(
  parent: string,
  owner: StageOwner,
  liveness: (pid: number) => StageOwner | "dead",
): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const match = stageNamePattern.exec(name);
    if (match === null) continue;
    const path = join(parent, name);
    const pid = Number(match[1]);
    const marked = readOwner(path);
    // Missing marker covers the window between mkdir and writing the owner file.
    if (pid === owner.pid && (marked === undefined || sameOwner(marked, owner))) continue;
    const state = liveness(pid);
    if (
      state === "dead" ||
      (marked?.start !== undefined && state.start !== undefined && marked.start !== state.start)
    ) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}

/** Final artifacts (`bin`, `cdylib`, `staticlib`) and `.d` records of `packageIds` inside `stage`. */
export function stagedFinalFiles(
  artifacts: readonly CargoArtifact[],
  stage: Stage,
  packageIds: ReadonlySet<string>,
): StagedFile[] {
  const files = new Map<string, StagedFile>();
  const add = (from: string, packageId: string): void => {
    const inside = withinFolder(stage.path, from);
    if (inside !== undefined && !files.has(from)) {
      files.set(from, { from, to: join(stage.directories.artifact, inside), packageId });
    }
  };
  for (const { packageId, kinds, files: filenames } of artifacts) {
    if (!packageIds.has(packageId)) continue;
    for (const file of filenames) {
      if (withinFolder(stage.path, file) === undefined) continue;
      if (finalArtifact(kinds, file)) add(file, packageId);
      const record = recordBeside(file);
      if (existsSync(record)) add(record, packageId);
    }
  }
  return [...files.values()];
}

/** Move staged files into the artifact directory by atomic rename (with cross-fs copy+rename fallback). */
// @mara implements ADR-STAGED-BUILDS
export function moveStagedFiles(stage: Stage, files: readonly StagedFile[]): Map<string, string[]> {
  const problems = new Map<string, string[]>();
  const stagesDir = join(stage.directories.artifact, stageFolderName);
  for (const file of files) {
    const inside = withinFolder(stage.path, file.from);
    if (
      inside === undefined ||
      file.to !== join(stage.directories.artifact, inside) ||
      withinFolder(stagesDir, file.to) !== undefined
    ) {
      pushMap(problems, file.packageId, `${file.from} is no file of the stage ${stage.path}`);
      continue;
    }
    try {
      mkdirSync(dirname(file.to), { recursive: true });
      try {
        renameSync(file.from, file.to);
      } catch (error) {
        // Cross-filesystem EXDEV fallback: copy beside the destination, then atomically rename onto it.
        if (errorCode(error) !== "EXDEV") throw error;
        const copy = join(dirname(file.to), `.${basename(file.to)}.nx-rust-${process.pid}`);
        try {
          copyFileSync(file.from, copy);
          renameSync(copy, file.to);
        } catch (copyError) {
          rmSync(copy, { force: true });
          throw copyError;
        }
      }
    } catch (error) {
      pushMap(
        problems,
        file.packageId,
        `could not move ${file.from} to ${file.to}: ${messageOf(error)}`,
      );
    }
  }
  return problems;
}

function processState(pid: number): StageOwner | "dead" {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") return "dead";
  }
  return { pid, start: processStart(pid) };
}

/** Process start timestamp (Linux `/proc/<pid>/stat` ticks or `ps -o lstart=`) to detect PID reuse. */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name, field 2, is in parentheses and may hold spaces.
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (ticks !== undefined && /^\d+$/.test(ticks)) return `ticks:${ticks}`;
  } catch {
    // No /proc, as on macOS.
  }
  const run = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const started = run.status === 0 ? run.stdout.trim() : "";
  return started === "" ? undefined : `lstart:${started}`;
}

export function pathInStage(stage: Stage, file: string): string | undefined {
  const inside = withinFolder(stage.directories.artifact, file);
  return inside === undefined ||
    withinFolder(join(stage.directories.artifact, stageFolderName), file) !== undefined
    ? undefined
    : join(stage.path, inside);
}

function finalArtifact(kinds: readonly unknown[], file: string): boolean {
  if (/\.(rlib|rmeta)$/.test(file)) return false;
  if (kinds.includes("bin")) return true;
  return /\.(a|lib)(\.dwp)?$/.test(file) ? kinds.includes("staticlib") : kinds.includes("cdylib");
}

function recordBeside(file: string): string {
  const name = basename(file)
    .replace(/\.dwp$/, "")
    .replace(/\.(so|dylib|a|lib|dll|wasm|exe|rlib|rmeta)$/, "");
  return join(dirname(file), `${name}.d`);
}

const withinFolder = (folder: string, path: string): string | undefined =>
  isAbsolute(path) ? relativeInside(folder, path) || undefined : undefined;

const sameOwner = (a: StageOwner | undefined, b: StageOwner): boolean =>
  a?.pid === b.pid && a.start === b.start;

function makeFolder(path: string, owner: StageOwner): boolean {
  for (let retry = false; ; retry = true) {
    try {
      mkdirSync(path);
      return true;
    } catch (error) {
      if (retry || errorCode(error) !== "EEXIST") {
        throw new StageError(`could not make the stage ${path}: ${messageOf(error)}`);
      }
    }
    if (sameOwner(readOwner(path), owner)) return false;
    rmSync(path, { recursive: true, force: true });
  }
}

function readOwner(path: string): StageOwner | undefined {
  try {
    const owner = JSON.parse(
      readFileSync(join(path, ownerFileName), "utf8"),
    ) as Partial<StageOwner>;
    return typeof owner.pid === "number"
      ? { pid: owner.pid, start: typeof owner.start === "string" ? owner.start : undefined }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stage whole-workspace `build` and all `napi-build`/`wasm-build` compiles.
 * Never stage `test` (`cargo test` would bake the stage path into `CARGO_BIN_EXE_<name>`).
 */
export function stagesCommand(target: string | undefined, selection: GroupSelection): boolean {
  return (
    (target === "build" && selection.kind === "workspace") ||
    target === "napi-build" ||
    target === "wasm-build"
  );
}

export function withStage(
  invocation: GroupInvocation,
  stage: Stage,
  recordsInStage = false,
): GroupInvocation {
  const flags = stageFlags(stage);
  const add = (args: readonly string[]): string[] => {
    const sepIndex = args.indexOf("--");
    return sepIndex === -1
      ? [...args, ...flags]
      : [...args.slice(0, sepIndex), ...flags, ...args.slice(sepIndex)];
  };
  return {
    ...invocation,
    unstagedArgs: invocation.unstagedArgs ?? invocation.args,
    args: add(invocation.args),
    steps: invocation.steps.map((step) => ({ ...step, args: add(step.args) })),
    ...(invocation.inputCheck && recordsInStage
      ? { inputCheck: { ...invocation.inputCheck, recordsFolder: stage.path } }
      : {}),
  };
}

/** Refuse builds of one crate with overlapping outputs before cargo runs. */
// @mara implements REQ-DIAGNOSTICS
// @mara implements ADR-STAGED-BUILDS
export function sharedBuildFolders(
  ids: readonly string[],
  context: ExecutorContext,
): Map<string, string> {
  const graph = context.taskGraph?.tasks ?? {};
  const projects = new Set(ids.map((id) => graph[id]?.target.project));
  const builds = new Map<string, BuildOutputs>();
  for (const task of Object.values(graph)) {
    const build = projects.has(task.target.project) ? buildOutputs(task, context) : undefined;
    if (build) builds.set(task.id, build);
  }
  const refused = new Map<string, string>();
  for (const id of ids) {
    const own = builds.get(id);
    if (!own) continue;
    const folders = new Set<string>();
    const others: string[] = [];
    for (const [otherId, other] of builds) {
      if (otherId === id || graph[otherId].target.project !== graph[id].target.project) continue;
      const shared = sharedOutput(own, other);
      if (typeof shared === "object") {
        refused.set(id, `${id}: ${shared.problem}. Run these tasks in separate nx commands.`);
        break;
      }
      if (shared !== undefined) {
        others.push(otherId);
        folders.add(shared);
      }
    }
    if (others.length > 0) {
      refused.set(
        id,
        `${id}: ${others.join(" and ")} of this command ${others.length === 1 ? "builds" : "build"} the same crate into the same folder of its artifact directory, ${[...folders].join(" and ")}, so that one build could overwrite the other's files. The task does not run, so that Nx stores no result for it. Run these tasks in separate nx commands.`,
      );
    }
  }
  return refused;
}

// Match concrete files before cargo creates them; a directory can match both
// output lists even when an exclusion removes every file below it.
function sharedOutput(a: BuildOutputs, b: BuildOutputs): string | { problem: string } | undefined {
  const artifacts = [...a.artifacts, ...b.artifacts];
  const files = [...new Set([...artifacts, ...artifacts.map(recordBeside)])];
  const paths = [...new Set([...files, ...a.literals, ...b.literals])].filter(
    (path) => !files.some((file) => belowOutput(file, path)),
  );
  const left = a.matches(paths);
  if ("problem" in left) return left;
  const right = b.matches(paths);
  if ("problem" in right) return right;
  const shared = paths.find((_, index) => left[index] && right[index]);
  if (shared !== undefined) {
    if (!files.includes(shared)) return shared;
    return (
      a.literals.find((path) => b.literals.includes(path) && belowOutput(shared, path)) ??
      dirname(shared)
    );
  }

  // A profile may still contain dep-info/other files after excluding its binary,
  // and custom globs can name files Cargo never lists.
  // Ignore exclusions when `!(...)` appears, because Nx can re-include files under it.
  const excl = (build: BuildOutputs) => {
    const neg = build.outputs.filter((p) => p.startsWith("!"));
    return neg.some((p) => p.includes("!(")) ? [] : neg.map((p) => p.slice(1));
  };
  const excluded = new Set([...excl(a), ...excl(b)]);
  const checked = new Set(paths);
  const declarations = (build: BuildOutputs) =>
    build.outputs
      .filter((p) => !p.startsWith("!") && !files.includes(p) && !excluded.has(p))
      .map((p) => outputPattern(p, checked.has(p)));
  const exclusions = [...excluded].map(outputSegments);
  const peers = declarations(b);
  for (const first of declarations(a)) {
    for (const second of peers) {
      if (mayOverlap(first, second, exclusions)) {
        return first.folder.length >= second.folder.length ? first.folder : second.folder;
      }
    }
  }
  return undefined;
}

// Nx includes descendants of matched directories, so trailing ** collapses to *.
const outputSegments = (path: string): string[] =>
  path === "." ? [] : path.replace(/(^|\/)(?:\*\*\/\*|\*\*)$/, "$1*").split("/");

// A slash inside an alternative can change segment alignment; count nested groups too.
function losesAlignment(part: string): boolean {
  if (part === "**" || /[!?*]\(/.test(part)) return true;
  if (!/[{(]/.test(part)) return false;
  // A class or escape can hide a closing delimiter inside an open group.
  if (part.includes("[") || part.includes("\\")) return true;
  let braces = 0;
  let parens = 0;
  for (const c of part) {
    braces += c === "{" ? 1 : c === "}" ? -1 : 0;
    parens += c === "(" ? 1 : c === ")" ? -1 : 0;
    if (braces < 0 || parens < 0) return true;
  }
  return braces !== 0 || parens !== 0;
}

function outputPattern(path: string, checked: boolean) {
  const segments = outputSegments(path);
  const wildcard = segments.findIndex((part) => literalSegment(part) !== part);
  const folder = wildcard === -1 ? path : segments.slice(0, wildcard).join("/") || ".";
  // Only descendants remain after the literal itself has been checked.
  if (wildcard === -1) segments.push("*");
  // After ** or an alternative spanning folders, the same index can refer to different levels.
  const unaligned = segments.findIndex(losesAlignment);
  if (unaligned !== -1) segments.splice(unaligned, segments.length, "*");
  const parts = segments.map((pattern) => {
    const literal = literalSegment(pattern);
    if (literal !== undefined) return { pattern, prefix: literal, suffix: literal, literal };
    const ends = /[()\\]/.test(pattern) ? [""] : pattern.split(/[*?{}[\]]/);
    return { pattern, prefix: ends[0], suffix: ends[ends.length - 1], literal };
  });
  return { parts, folder, unaligned: unaligned !== -1, checked };
}

function mayOverlap(
  a: ReturnType<typeof outputPattern>,
  b: ReturnType<typeof outputPattern>,
  exclusions: string[][],
): boolean {
  // Nx already checked the literal and its ancestors; only a deeper pattern can match a descendant alone.
  if (
    (a.checked && !b.unaligned && a.parts.length > b.parts.length) ||
    (b.checked && !a.unaligned && b.parts.length > a.parts.length)
  ) {
    return false;
  }
  for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
    const l = a.parts[i];
    const r = b.parts[i];
    if (l.pattern === r.pattern) continue;
    if (
      (l.literal !== undefined && r.literal !== undefined && l.literal !== r.literal) ||
      (!l.prefix.startsWith(r.prefix) && !r.prefix.startsWith(l.prefix)) ||
      (!l.suffix.endsWith(r.suffix) && !r.suffix.endsWith(l.suffix))
    ) {
      return false;
    }
  }
  // A shared path must satisfy both patterns, so an exclusion matching either segment covers their intersection.
  const depth = Math.max(a.parts.length, b.parts.length);
  return !exclusions.some((parts) =>
    parts.every(
      (part, i) =>
        (part === "*" && i < depth) || part === a.parts[i]?.pattern || part === b.parts[i]?.pattern,
    ),
  );
}
