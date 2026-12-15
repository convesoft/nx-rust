import type { ExecutorContext } from "@nx/devkit";
import { lockfileExecutor, targetCargoMetadataKey } from "../../graph/targets";
import type { CargoTargetOptions } from "../command";
import { collectBaseline } from "../coverage-baseline";
import { declaredOptionsOf } from "../declared-options";
import { runTask } from "../task";
import type { PluginExecutor } from "../task-guards";

const executor: PluginExecutor = {
  name: lockfileExecutor,
  shortName: "lockfile",
  declared: declaredOptionsOf(lockfileExecutor),
  serves: (target) => target === "lockfile" || target === "hakari-check",
};

// No batch implementation so `lockfile`, `hakari-check`, and `coverage-baseline` never join a batch.
// @mara implements REQ-STABLE-FEATURES
// @mara implements REQ-INFERRED-TARGETS
// @mara implements REQ-EXTERNAL-DEPS
export default function lockfile(
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  const metadata = context.target?.metadata?.[targetCargoMetadataKey] as
    | { target?: unknown }
    | undefined;
  return metadata?.target === "coverage-baseline"
    ? collectBaseline(options, context)
    : runTask(executor, options, context);
}
