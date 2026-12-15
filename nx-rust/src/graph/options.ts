import { formatList, isRecord } from "../common";
import { inferredTargetNames, releasePublishTarget } from "./targets";

export type TargetNames = Readonly<Record<string, string>>;

const pluginOptionsWhere = "in the options of the @convesoft/nx-rust entry in nx.json";

// @mara implements REQ-TARGET-NAMES
export function readTargetNames(options: unknown): TargetNames {
  const value = isRecord(options) ? options.targetNames : undefined;
  if (value === undefined) return {};
  const where = `"targetNames" ${pluginOptionsWhere}`;
  if (!isRecord(value)) {
    throw new Error(
      `${where} has to be an object that maps the default name of an inferred target to the name to use, such as { "lint": "clippy" }.`,
    );
  }
  const renamable = inferredTargetNames.filter((t) => t !== releasePublishTarget);
  const renamableList = formatList(renamable.map((t) => `"${t}"`));
  if (Object.prototype.hasOwnProperty.call(value, releasePublishTarget)) {
    throw new Error(
      `${where} names "${releasePublishTarget}", but Nx release runs the publish target only under that name, so it cannot be renamed. Remove the key "${releasePublishTarget}" from "targetNames"; the targets that can be renamed are ${renamableList}.`,
    );
  }
  const known = new Set<string>(renamable);
  const unknown = Object.keys(value).filter((t) => !known.has(t));
  if (unknown.length > 0) {
    throw new Error(
      `${where} names ${formatList(unknown.map((t) => `"${t}"`))}, which ${unknown.length === 1 ? "is not the default name of an inferred target" : "are not default names of inferred targets"}. The targets that can be renamed are ${renamableList}.`,
    );
  }
  for (const [target, name] of Object.entries(value)) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error(
        `${where} gives the target "${target}" ${JSON.stringify(name)}, but a target name has to be a string that is not empty.`,
      );
    }
  }
  return value as TargetNames;
}

// @mara implements REQ-EXTERNAL-DEPS
export function readLocked(options: unknown): boolean {
  const value = isRecord(options) ? options.locked : undefined;
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error(
      `"locked" ${pluginOptionsWhere} is ${JSON.stringify(value)}, but it has to be true or false.`,
    );
  }
  return value;
}
