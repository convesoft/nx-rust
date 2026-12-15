import { dirname, resolve } from "node:path";
import { tableSettings } from "../cargo/build-settings";
import { isRecord } from "../common";
import { shellQuote } from "./artifact-kinds";
import { unrepeatableValue } from "./script-input";

export const clippyConfigurationEnd = "end of clippy configuration";

// Reads `env.CLIPPY_CONF_DIR` from Cargo config files (resolving `relative = true` against the `.cargo` parent).
// @mara implements REQ-INPUT-FILES
export function configuredClippyFolders(workspaceRoot: string, env: NodeJS.ProcessEnv): string[] {
  const folders = tableSettings(workspaceRoot, env, "env", "CLIPPY_CONF_DIR").flatMap(
    ({ file, value }) => {
      if (typeof value === "string") return [value];
      if (!isRecord(value) || typeof value.value !== "string") return [];
      return [value.relative === true ? resolve(dirname(dirname(file)), value.value) : value.value];
    },
  );
  return [...new Set(folders)];
}

// Runtime input for `lint` hashing the Clippy config file reached via `CLIPPY_CONF_DIR` (env or Cargo `[env]`).
// Walks up via `cd -P` from each folder like clippy-driver, printing both `.clippy.toml` and `clippy.toml` when present.
export function clippyConfigurationCommand(
  workspaceRoot: string,
  configured: readonly string[] = [],
): string {
  const folder = workspaceRoot === "." ? "." : `./${workspaceRoot}`;
  // Prefix relative paths with `./` so `cd` never treats `-` as previous dir or searches CDPATH.
  const lookup = [
    "nx_rust_clippy() (",
    "unset CDPATH;",
    `cd ${shellQuote(folder)} || { ${unrepeatableValue}; exit 0; };`,
    "d=$1; case $d in /*) ;; *) d=./$d ;; esac;",
    `if [ -z "$1" ] || ! cd -P -- "$d"; then echo 'names no folder'; exit 0; fi;`,
    "while :; do found=;",
    "for name in .clippy.toml clippy.toml; do",
    'if [ -e "$name" ] && [ ! -d "$name" ]; then found=1;',
    'if [ -r "$name" ]; then',
    `if size=$(wc -c < "$name"); then echo "$name" $size; cat "$name" || ${unrepeatableValue}; echo; else ${unrepeatableValue}; fi;`,
    'else echo "$name cannot be read"; fi;',
    "fi; done;",
    '[ -n "$found" ] && break;',
    `if [ "$(pwd -P)" = / ]; then echo 'no configuration file'; break; fi;`,
    `cd -P .. || { ${unrepeatableValue}; break; };`,
    "done;",
    `echo '${clippyConfigurationEnd}'`,
    ");",
  ].join(" ");
  const calls = [
    `if [ -n "\${CLIPPY_CONF_DIR+x}" ]; then echo 'CLIPPY_CONF_DIR of the environment'; nx_rust_clippy "$CLIPPY_CONF_DIR"; fi;`,
    ...configured.map(
      (value, index) =>
        `echo 'CLIPPY_CONF_DIR of the Cargo configuration ${index + 1}'; nx_rust_clippy ${shellQuote(value)};`,
    ),
  ].join(" ");
  return `{ ${lookup} ${calls} } 2>/dev/null; true`;
}
