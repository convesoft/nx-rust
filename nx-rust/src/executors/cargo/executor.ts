import type { ExecutorContext, TaskGraph } from "@nx/devkit";
import {
  cargoExecutor,
  cargoOutputsExecutor,
  type InferredTargetName,
  outputsTargets,
} from "../../graph/targets";
import { type BatchReport, runBatch } from "../batch";
import type { CargoTargetOptions } from "../command";
import { declaredOptionsOf } from "../declared-options";
import { runTask } from "../task";
import type { PluginExecutor } from "../task-guards";

const cargo: PluginExecutor = {
  name: cargoExecutor,
  shortName: "cargo",
  declared: declaredOptionsOf(cargoExecutor),
  serves: (target: InferredTargetName) =>
    !outputsTargets.has(target) && target !== "run" && target !== "lockfile",
};

// Separate executor name for `build`/`doc` so Nx batches and stores outputs before dependents (`ADR-TEST-AFTER-BUILD`).
const cargoOutputs: PluginExecutor = {
  name: cargoOutputsExecutor,
  shortName: "cargo-outputs",
  declared: declaredOptionsOf(cargoOutputsExecutor),
  serves: (target: InferredTargetName) => outputsTargets.has(target),
};

// @mara implements REQ-INFERRED-TARGETS
export default function cargoTask(
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  return runTask(cargo, options, context);
}

// @mara implements REQ-BATCHING
export function batch(
  taskGraph: TaskGraph,
  inputs: Record<string, CargoTargetOptions>,
  _overrides: unknown,
  context: ExecutorContext,
): AsyncGenerator<BatchReport> {
  return runBatch(cargo, taskGraph, inputs, context);
}

export function outputsTask(
  options: CargoTargetOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  return runTask(cargoOutputs, options, context);
}

export function outputsBatch(
  taskGraph: TaskGraph,
  inputs: Record<string, CargoTargetOptions>,
  _overrides: unknown,
  context: ExecutorContext,
): AsyncGenerator<BatchReport> {
  return runBatch(cargoOutputs, taskGraph, inputs, context);
}
