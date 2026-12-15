import { dirname, resolve } from "node:path";
import { buildSettingsAndUnreadable } from "./build-settings";

/** Effective `build.dep-info-basedir` (absolute), or `undefined` if unset or obscured by an unreadable file. */
export function configuredDepInfoBasedir(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnvironment = env.CARGO_BUILD_DEP_INFO_BASEDIR;
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return resolve(folder, fromEnvironment);
  }
  for (const entry of buildSettingsAndUnreadable(folder, env, "dep-info-basedir")) {
    if ("unreadable" in entry) {
      return undefined;
    }
    if (typeof entry.value === "string") {
      return resolve(dirname(dirname(entry.file)), entry.value);
    }
  }
  return undefined;
}
