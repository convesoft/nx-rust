import type { ProjectGraph, Task } from "@nx/devkit";
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { messageOf } from "../common";
import { loadNxDependency, loadTaskEnv, NxBridgeError } from "../compatibility/nx-bridge";
import {
  rootDotenvFiles,
  runDependentVariables,
  TaskEnvironmentError,
  withNxBridge,
} from "./task-env";

export type DotenvTask = Pick<Task, "id" | "projectRoot"> & {
  target: { project: string; target: string; configuration?: string };
};

export interface TaskDotenv {
  /** Resolve dotenv-expand from the same Nx installation as the parser. */
  nxFile: string;
  /** Root files before merging. Nx unloads each one separately. */
  roots: Record<string, string>[];
  raw: Record<string, string>;
  origin: Map<string, string>;
  loadSwitches: string[];
  vaults: string[];
}

export function readTaskDotenv(task: DotenvTask, graph: ProjectGraph, root: string): TaskDotenv {
  const { getEnvFilesForTask: filesOf, file: taskEnvFile } = withNxBridge(() =>
    loadTaskEnv(root, ["getEnvFilesForTask"]),
  );
  let paths: unknown;
  try {
    paths = filesOf(task, graph);
  } catch (error) {
    throw new TaskEnvironmentError(
      `getEnvFilesForTask of the installed Nx fails for ${task.id} (${messageOf(error)})`,
    );
  }
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
    throw new TaskEnvironmentError(
      `getEnvFilesForTask of the installed Nx gives no list of files for ${task.id}`,
    );
  }
  const existing = [...new Set(paths.map((path: string) => normalize(path)))].filter((path) =>
    existsSync(join(root, path)),
  );
  // dotenv reads vaults beside each root file (even if absent) and beside the last existing task file.
  const vaults = [
    ...rootDotenvFiles.map((name) => `${name}.vault`),
    ...(existing.length === 0 ? [] : [`${existing[existing.length - 1]}.vault`]),
  ].filter((path, index, all) => all.indexOf(path) === index && existsSync(join(root, path)));
  const roots = new Map<string, Record<string, string>>();
  const raw: Record<string, string> = {};
  const origin = new Map<string, string>();
  const loadSwitches: string[] = [];
  if (existing.length > 0) {
    const dotenv = nxDependency(taskEnvFile, "dotenv") as { parse?: unknown };
    if (typeof dotenv.parse !== "function") {
      throw new TaskEnvironmentError("the dotenv package of the installed Nx lacks parse");
    }
    const parse = dotenv.parse as (source: string) => Record<string, string>;
    // dotenv's config keeps the first file's definition and skips unreadable files.
    for (const path of existing) {
      let content: string;
      try {
        content = readFileSync(join(root, path), "utf8");
      } catch {
        continue;
      }
      const parsed = parse(content);
      if (rootDotenvFiles.some((file) => file === path)) {
        roots.set(path, parsed);
      }
      for (const [name, value] of Object.entries(parsed)) {
        if (name === "NX_LOAD_DOT_ENV_FILES") {
          loadSwitches.push(path);
        }
        if (!origin.has(name)) {
          raw[name] = value;
          origin.set(name, path);
        }
      }
    }
  }
  return {
    nxFile: taskEnvFile,
    roots: rootDotenvFiles.flatMap((file) => roots.get(file) ?? []),
    raw,
    origin,
    loadSwitches,
    vaults,
  };
}

// Statically checks task dotenv files against `dotenv-expand` behavior so single and
// batch runs cannot diverge. Diagnostics must never echo variable values.
// @mara implements REQ-BATCHING
export function dotenvProblem(
  { raw, origin, loadSwitches, vaults }: TaskDotenv,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const dotenvKey = (env.DOTENV_KEY ?? "") !== "" || (raw.DOTENV_KEY ?? "") !== "";
  if (dotenvKey && vaults.length > 0) {
    return `DOTENV_KEY is set and ${vaults[0]} exists, so Nx reads the task's dotenv variables from that vault, which @convesoft/nx-rust cannot check. The task does not run, so that Nx stores no result for it. Remove the vault or unset DOTENV_KEY for this command.`;
  }
  if (loadSwitches.length > 0) {
    return `${loadSwitches.join(" and ")} ${loadSwitches.length === 1 ? "defines" : "define"} NX_LOAD_DOT_ENV_FILES, which decides in the nx process whether Nx loads the task's dotenv files at all, while the task's own environment can end with the file's value; @convesoft/nx-rust then cannot tell whether Nx loaded them, nor check them. The task does not run, so that Nx stores no result for it. Remove the definition of NX_LOAD_DOT_ENV_FILES from ${loadSwitches.join(" and ")}; to switch the loading of dotenv files off, set NX_LOAD_DOT_ENV_FILES=false in the environment of the nx command, in the shell or the CI settings.`;
  }
  // Nx loads dotenv files only when NX_LOAD_DOT_ENV_FILES === "true" (`getTaskSpecificEnv`).
  if (env.NX_LOAD_DOT_ENV_FILES !== "true") {
    return undefined;
  }
  if (!Object.values(raw).some((value) => value.includes("$"))) {
    return undefined;
  }
  for (const name of Object.keys(raw)) {
    // Run-dependent variables never reach cargo as defined in dotenv.
    if (isRunDependent(name) || !raw[name].includes("$")) {
      continue;
    }
    const found = findUnsafeReference(name, raw, env);
    if (found === undefined) {
      continue;
    }
    if (found.kind === "run-dependent") {
      return `${origin.get(name)} makes Nx look up ${found.lookup} where it expands ${name}, and ${found.lookup} has a value there that depends on how the task runs: ${runDependentVariables[found.lookup]}. The task would get other values alone than in a batch, or in another output style, under one cache key. The task does not run, so that Nx stores no result for it. Remove the reference to ${found.lookup} from ${name}.`;
    }
    const via = found.via !== undefined ? ` (via ${found.via})` : "";
    return `${origin.get(name)} expands ${name}${via} through ${ambiguousReasonText[found.reason]}, from which @convesoft/nx-rust cannot tell statically which variables Nx looks up. The task does not run, so that Nx stores no result for it. Use plain $NAME or \${NAME} references with static variable names, brace unbraced references before following text, or escape literal $ as \\$.`;
  }
  return undefined;
}

type AmbiguousReason =
  | "unclosed-braced"
  | "dynamic-braced"
  | "assembled-dollar"
  | "unbraced-join"
  | "trailing-dollar"
  | "replace-pattern";

const ambiguousReasonText: Readonly<Record<AmbiguousReason, string>> = {
  "unclosed-braced": "an unclosed ${...} reference",
  "dynamic-braced": "a ${...} reference whose variable name is assembled dynamically",
  "assembled-dollar": "a $$ reference that can assemble a variable name dynamically",
  "unbraced-join": "an unbraced $ reference that can join adjacent text",
  "trailing-dollar": "a trailing $ that can join adjacent text",
  "replace-pattern": "a $ replacement pattern in a referenced value or default",
};

type StaticFinding =
  | { kind: "run-dependent"; lookup: string }
  | { kind: "ambiguous"; reason: AmbiguousReason; via?: string };

interface SiteContext {
  followedByIdent: boolean;
  followedByRefStart: boolean;
  /** An earlier escaped copy can receive a replacement regardless of the text here. */
  afterEscapedDollar: boolean;
}

type ScannedToken = ScannedReference | "escaped-dollar";

interface ScannedReference {
  key: string;
  op: string | null;
  rest: string;
  doubleDollar: boolean;
  site: SiteContext;
}

const identStart = /[A-Za-z_]/;
const identChar = /[A-Za-z0-9_]/;
const identFull = /^[A-Za-z_][A-Za-z0-9_]*$/;
const refStartChar = /[A-Za-z_{$]/;
const leadingIdent = /^([A-Za-z_][A-Za-z0-9_]*)/;
// Exact token regex of `dotenv-expand` (`lib/main.js`, `expandValue`).
const dotenvExpandToken = /(?<!\\)\${([^{}]+)}|(?<!\\)\$([A-Za-z_][A-Za-z0-9_]*)/;
// Odd run of `$` before `&`, `'`, or `` ` `` triggers String.prototype.replace specials (even after `\`).
const replaceSpecialPattern = /(?<!\$)(?:\$\$)*\$[&'`]/;

function hasOwn(record: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, name);
}

function isRunDependent(name: string): boolean {
  return hasOwn(runDependentVariables, name);
}

function candidateValues(
  key: string,
  raw: Record<string, string>,
  env: NodeJS.ProcessEnv,
): (string | undefined)[] {
  const envVal = hasOwn(env, key) ? env[key] : undefined;
  return hasOwn(raw, key) ? [raw[key], envVal] : [envVal];
}

function needsScan(value: string): boolean {
  return value.includes("$") || value.endsWith("\\");
}

function findUnsafeReference(
  name: string,
  raw: Record<string, string>,
  env: NodeJS.ProcessEnv,
): StaticFinding | undefined {
  // dotenv-expand rescans after each replacement, so an escaped copy introduced
  // by a substitution can capture a later match even after returning to the outer value.
  type Walk = Generator<Walk, boolean | StaticFinding, boolean>;
  const visited = new Map<string, boolean>();
  const override = hasOwn(env, name) ? env[name] : undefined;
  const plainOverride = override === undefined || !needsScan(override);
  const escapedSite: SiteContext = {
    followedByIdent: true,
    followedByRefStart: true,
    afterEscapedDollar: true,
  };

  function* walkKey(key: string, site: SiteContext, viaName: string | undefined): Walk {
    if (key === "") return false;
    if (isRunDependent(key)) return { kind: "run-dependent", lookup: key };
    const visitKey = `${key}\0${site.followedByIdent ? "1" : "0"}${site.followedByRefStart ? "1" : "0"}${site.afterEscapedDollar ? "1" : "0"}`;
    const previous = visited.get(visitKey);
    if (previous !== undefined) return previous;
    // Assume a cycle can reach an escape until all candidates finish, so it cannot cache false prematurely.
    visited.set(visitKey, true);
    let escaped = false;
    for (const candidate of candidateValues(key, raw, env)) {
      if (typeof candidate === "string" && needsScan(candidate)) {
        const candidateEscapes = yield walk(candidate, true, site, viaName);
        escaped ||= candidateEscapes;
      }
    }
    visited.set(visitKey, escaped);
    return escaped;
  }

  function* checkDoubleDollarTarget(
    key: string,
    site: SiteContext,
    viaName: string | undefined,
  ): Walk {
    const values = hasOwn(raw, key)
      ? [...candidateValues(key, raw, env), ""]
      : candidateValues(key, raw, env);
    let escaped = false;
    for (const candidate of values) {
      if (candidate === undefined || candidate === "") {
        if (site.followedByRefStart) {
          return { kind: "ambiguous", reason: "assembled-dollar", via: viaName };
        }
        continue;
      }
      if (candidate.includes("$") || candidate.startsWith("{")) {
        return { kind: "ambiguous", reason: "assembled-dollar", via: viaName };
      }
      const match = leadingIdent.exec(candidate);
      if (match === null) continue;
      const target = match[1];
      if (target.length === candidate.length && site.followedByIdent) {
        return { kind: "ambiguous", reason: "unbraced-join", via: viaName };
      }
      const afterTarget = candidate[target.length];
      const targetSite: SiteContext =
        afterTarget !== undefined
          ? {
              followedByIdent: false,
              followedByRefStart: refStartChar.test(afterTarget),
              afterEscapedDollar: site.afterEscapedDollar,
            }
          : site;
      // Never pass assembled target names as `via` so diagnostics do not echo values.
      const targetEscapes = yield walkKey(target, targetSite, viaName);
      escaped ||= targetEscapes;
    }
    return escaped;
  }

  function* walk(
    value: string,
    isSubstituted: boolean,
    outerSite: SiteContext,
    viaName: string | undefined,
  ): Walk {
    const scanned = scanReferences(value, isSubstituted, outerSite);
    if (scanned.ambiguous !== undefined) {
      return { kind: "ambiguous", reason: scanned.ambiguous, via: viaName };
    }
    let escaped = outerSite.afterEscapedDollar;
    for (const ref of scanned.references) {
      if (ref === "escaped-dollar") {
        escaped = true;
        continue;
      }
      const site = escaped ? escapedSite : ref.site;
      if (ref.key !== "" && isRunDependent(ref.key)) {
        return { kind: "run-dependent", lookup: ref.key };
      }
      // dotenv-expand has already seen the original value, so a direct self-reference
      // uses its default. A nonempty command override wins over the entire definition.
      // Keep checking overrides that can introduce escapes and all nested references.
      const directSelf = !isSubstituted && ref.key === name && plainOverride;
      // Only static identifier names written in dotenv files may appear as `via`.
      const nextVia = !isSubstituted && identFull.test(ref.key) ? ref.key : viaName;
      if (ref.doubleDollar) {
        // Direct expansion leaves `$` and rescans `$<val>`; replace() collapses `$$` to `$`. Check both.
        const assembledEscapes = yield checkDoubleDollarTarget(ref.key, site, nextVia);
        escaped ||= assembledEscapes;
      }
      if (!directSelf && ref.op !== ":+" && ref.op !== "+") {
        // `:+` and `+` test presence only without substituting `ref.key`.
        const keyEscapes = yield walkKey(ref.key, site, nextVia);
        escaped ||= keyEscapes;
      }
      if (needsScan(ref.rest)) {
        const defaultEscapes = yield walk(ref.rest, true, site, nextVia);
        escaped ||= defaultEscapes;
      }
    }
    // A trailing backslash from substitution can escape a `$` in the enclosing value.
    escaped ||= value.endsWith("\\") && outerSite.followedByRefStart;
    return escaped;
  }

  const stack: Walk[] = [
    walk(
      raw[name],
      false,
      { followedByIdent: false, followedByRefStart: false, afterEscapedDollar: false },
      undefined,
    ),
  ];
  let escaped = false;
  while (stack.length > 0) {
    const step = stack[stack.length - 1].next(escaped);
    if (step.done === false) {
      stack.push(step.value);
    } else if (typeof step.value === "boolean") {
      escaped = step.value;
      stack.pop();
    } else {
      return step.value;
    }
  }
  return undefined;
}

// Mirrors `dotenv-expand` (`expandValue`): `(?<!\\)` escaping, `replace()` first-match
// and special-pattern behavior, `split(null)` -> `"null"`, and dynamic `$` assembly.
function scanReferences(
  value: string,
  isSubstituted: boolean,
  outerSite: SiteContext,
): { references: ScannedToken[]; ambiguous?: AmbiguousReason } {
  const references: ScannedToken[] = [];
  if (isSubstituted && replaceSpecialPattern.test(value)) {
    return { references, ambiguous: "replace-pattern" };
  }

  const siteAt = (index: number): SiteContext => {
    const after = value[index];
    return after === undefined
      ? outerSite
      : {
          followedByIdent: identChar.test(after),
          followedByRefStart: refStartChar.test(after),
          afterEscapedDollar: false,
        };
  };

  let i = 0;
  while (i < value.length) {
    if (value[i] !== "$") {
      i += 1;
      continue;
    }
    // `(?<!\\)` skips any `$` preceded by `\` (including `\\$`); still track if it can capture a later match.
    if (i > 0 && value[i - 1] === "\\") {
      if (siteAt(i + 1).followedByRefStart) {
        references.push("escaped-dollar");
      }
      i += 1;
      continue;
    }
    if (value[i + 1] === "{") {
      if (value[i + 2] === "}") {
        if (isSubstituted) return { references, ambiguous: "dynamic-braced" };
        // `\${([^{}]+)}` requires >= 1 char; `${}` is plain text at top level.
        i += 3;
        continue;
      }
      let depth = 1;
      let j = i + 2;
      while (j < value.length && depth > 0) {
        if (value[j] === "{") depth += 1;
        else if (value[j] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }
      if (depth !== 0) {
        if (isSubstituted) return { references, ambiguous: "unclosed-braced" };
        // At top level an unclosed `${` is plain text unless a later token could supply `}`.
        if (dotenvExpandToken.test(value.slice(i + 2))) {
          return { references, ambiguous: "dynamic-braced" };
        }
        i += 2;
        continue;
      }
      const expression = value.slice(i + 2, j);
      // Match `dotenv-expand`: null splitter coerces to `"null"` in split/join.
      const opMatch = /(:\+|\+|:-|-)/.exec(expression);
      const splitter = opMatch ? opMatch[0] : null;
      const parts = expression.split(splitter as unknown as string);
      const key = parts.shift() as string;
      const rest = parts.join(splitter as unknown as string);
      if (/[${}]/.test(key)) return { references, ambiguous: "dynamic-braced" };
      references.push({ key, op: splitter, rest, doubleDollar: false, site: siteAt(j + 1) });
      i = j + 1;
      continue;
    }
    let k = i;
    while (k < value.length && value[k] === "$") k += 1;
    const dollars = k - i;
    const after = value[k];
    if (after === "{") {
      return { references, ambiguous: "assembled-dollar" };
    }
    if (after !== undefined && identStart.test(after)) {
      if (dollars >= 3) return { references, ambiguous: "assembled-dollar" };
      let j = k + 1;
      while (j < value.length && identChar.test(value[j])) j += 1;
      const key = value.slice(k, j);
      if (
        !isRunDependent(key) &&
        isSubstituted &&
        j === value.length &&
        outerSite.followedByIdent
      ) {
        return { references, ambiguous: "unbraced-join" };
      }
      references.push({ key, op: null, rest: "", doubleDollar: dollars === 2, site: siteAt(j) });
      i = j;
      continue;
    }
    if (after === undefined && isSubstituted && outerSite.followedByRefStart) {
      return { references, ambiguous: "trailing-dollar" };
    }
    i = k;
  }
  return { references };
}

export function nxDependency(nxFile: string, name: string): Record<string, unknown> {
  try {
    return loadNxDependency(nxFile, name);
  } catch (error) {
    if (error instanceof NxBridgeError && error.failure.kind === "load") {
      throw new TaskEnvironmentError(
        `${name} of the installed Nx cannot be loaded (${error.failure.reason})`,
      );
    }
    throw error;
  }
}
