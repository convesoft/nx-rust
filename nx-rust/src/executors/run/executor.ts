import type { ExecutorContext } from "@nx/devkit";
import { runExecutor } from "../../graph/targets";
import type { CargoTargetOptions } from "../command";
import { declaredOptionsOf } from "../declared-options";
import { runTask } from "../task";
import type { PluginExecutor } from "../task-guards";

const executor: PluginExecutor = {
  name: runExecutor,
  shortName: "run",
  declared: declaredOptionsOf(runExecutor),
  serves: (target) => target === "run",
};

// No batch implementation because `cargo run` accepts only one package.
// @mara implements REQ-INFERRED-TARGETS
export default function run(
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  return runTask(executor, options, context);
}
