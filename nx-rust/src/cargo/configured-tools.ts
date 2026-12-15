import { dirname, resolve } from "node:path";
import { BuildSetting, buildSettings } from "./build-settings";

export interface ConfiguredTools {
  rustc: string[];
  rustdoc: string[];
}

export const noConfiguredTools: ConfiguredTools = { rustc: [], rustdoc: [] };

// @mara implements REQ-TOOLCHAIN-KEY
export function configuredTools(workspaceRoot: string, env: NodeJS.ProcessEnv): ConfiguredTools {
  return {
    rustc: configuredPrograms(buildSettings(workspaceRoot, env, "rustc")),
    rustdoc: configuredPrograms(buildSettings(workspaceRoot, env, "rustdoc")),
  };
}

// Record both the include-applied winner and the non-included winner (Cargo 1.91 ignores include).
function configuredPrograms(settings: readonly BuildSetting[]): string[] {
  const programs = [
    program(settings[0]),
    program(settings.find((setting) => !setting.included)),
  ].filter((found): found is string => found !== undefined);
  return [...new Set(programs)];
}

function program(setting: BuildSetting | undefined): string | undefined {
  if (setting === undefined || typeof setting.value !== "string") {
    return undefined;
  }
  return setting.value.includes("/")
    ? resolve(dirname(dirname(setting.file)), setting.value)
    : setting.value;
}
