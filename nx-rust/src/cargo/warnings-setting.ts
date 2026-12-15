import { spawnSync } from "node:child_process";
import { cargoVersionAtLeast, parseCargoVersion } from "../compatibility/cargo-version";
import { buildSettings } from "./build-settings";

// Cargo honours `build.warnings` starting in 1.97.
const honouredFrom = { major: 1, minor: 97 };

export interface DeniedWarnings {
  source: string;
}

// @mara implements REQ-BATCHING
function configuredWarnings(
  folder: string,
  env: Readonly<Record<string, string | undefined>>,
): { value: string; source: string } | undefined {
  const fromEnvironment = env.CARGO_BUILD_WARNINGS;
  if (fromEnvironment !== undefined) {
    return { value: fromEnvironment, source: `CARGO_BUILD_WARNINGS is ${fromEnvironment}` };
  }
  const setting = buildSettings(folder, env, "warnings").find(
    (entry) => typeof entry.value === "string",
  );
  return setting === undefined
    ? undefined
    : {
        value: setting.value as string,
        source: `${setting.file} sets build.warnings = ${JSON.stringify(setting.value)}`,
      };
}

// @mara implements REQ-TEST-RUNNER
export function denyingSetting(folder: string, env: NodeJS.ProcessEnv): string | undefined {
  const setting = configuredWarnings(folder, env);
  return setting?.value === "deny" ? setting.source : undefined;
}

/** Returns what denies warnings if Cargo honours `build.warnings = "deny"` (unknown version counts as denied). */
export function deniedWarnings(folder: string, env: NodeJS.ProcessEnv): DeniedWarnings | undefined {
  const setting = configuredWarnings(folder, env);
  if (setting?.value !== "deny") {
    return undefined;
  }
  const run = spawnSync("cargo", ["--version"], {
    cwd: folder,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const version = run.status === 0 ? parseCargoVersion(run.stdout ?? "") : undefined;
  if (version !== undefined && !cargoVersionAtLeast(version, honouredFrom)) {
    return undefined;
  }
  return { source: setting.source };
}
