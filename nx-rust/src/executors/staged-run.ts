import { DirectoryReportError } from "../cargo/directories";
import { type GroupMember, type LiveOutput, type MemberResult, runGroup } from "./group-run";
import type { GroupSelection } from "./groups";
import { runNapiGroup } from "./napi-build";
import {
  createStage,
  moveStagedFiles,
  physicalDirectories,
  removeStage,
  type Stage,
  StageError,
  stagedFinalFiles,
  stagesCommand,
  withStage,
} from "./stage";
import { runWasmGroup } from "./wasm-build";

/** Run a task group through its target runner, staging whole-workspace builds and artifact builds. */
// @mara implements ADR-STAGED-BUILDS
export async function runTargetGroup(
  members: readonly GroupMember[],
  selection: GroupSelection,
  verbose: boolean,
  live: LiveOutput = "none",
): Promise<MemberResult[]> {
  const [first] = members;
  const target = first?.prepared.target;
  const run =
    target === "napi-build"
      ? runNapiGroup
      : target === "wasm-build"
        ? runWasmGroup
        : (group: readonly GroupMember[], v: boolean, l: LiveOutput) => runGroup(group, v, l);
  if (first === undefined || !stagesCommand(target, selection)) return run(members, verbose, live);
  let stage: Stage;
  try {
    stage = createStage(
      first.invocation.inputCheck?.directories ??
        first.invocation.directories ??
        physicalDirectories(first.invocation.cwd, first.prepared.env),
    );
  } catch (error) {
    if (!(error instanceof StageError) && !(error instanceof DirectoryReportError)) throw error;
    return members.map((member) => ({
      success: false,
      output: stageMessage(member.prepared.task, [error.message]),
    }));
  }
  const staged = members.map((member) => ({
    ...member,
    invocation: withStage(member.invocation, stage, target !== "build"),
  }));
  // Move a `build`'s own files right after cargo so post-cargo checks read them in place.
  const moveProblems = new Map<string, string[]>();
  const packageIds = new Set(
    staged.flatMap((m) => (m.invocation.package ? [m.invocation.package.id] : [])),
  );
  let results: MemberResult[];
  let removal: string | undefined;
  try {
    results =
      target === "build"
        ? await runGroup(staged, verbose, live, (artifacts) => {
            for (const [id, problems] of moveStagedFiles(
              stage,
              stagedFinalFiles(artifacts, stage, packageIds),
            )) {
              moveProblems.set(id, [...(moveProblems.get(id) ?? []), ...problems]);
            }
          })
        : await run(staged, verbose, live);
  } finally {
    removal = removeStage(stage);
  }
  return staged.map((member, index) => {
    const { success, output } = results[index];
    const problems = moveProblems.get(member.invocation.package?.id ?? "") ?? [];
    return {
      success: success && problems.length === 0,
      output: [
        output,
        problems.length > 0 ? stageMessage(member.prepared.task, problems) : "",
        removal ? `${member.prepared.task}: warning: ${removal}.` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  });
}

// @mara implements REQ-DIAGNOSTICS
export function stageMessage(task: string, problems: readonly string[]): string {
  return `${task}: @convesoft/nx-rust builds this task's cargo command in a stage of its own, in the artifact directory, and moves only the task's own files out of it, so that it replaces no file of another crate's build; ${problems.join("; ")}. The task fails, so that Nx stores no result for it. Check that the artifact directory can be written to and has space, and run the command again.`;
}
