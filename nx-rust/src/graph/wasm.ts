import { shellQuote } from "./artifact-kinds";
import { recordedInput, unrepeatableValue } from "./script-input";

export const wasmTriple = "wasm32-unknown-unknown";
export const wasmPackageFolder = "pkg";
export const wasmTargets = ["bundler", "web", "nodejs"] as const;
export type WasmTarget = (typeof wasmTargets)[number];
export const defaultWasmTarget: WasmTarget = "bundler";

// `wasm-bindgen` toggles features whenever these variables are present (even empty).
export const wasmBindgenVariables = [
  "WASM_BINDGEN_ANYREF",
  "WASM_BINDGEN_EXTERNREF",
  "WASM_BINDGEN_MULTI_VALUE",
] as const;

// Nx 24 hashes unset and empty `env` inputs identically, so the probe explicitly prints set/unset for each flag.
// @mara implements REQ-ARTIFACT-CACHE
export function wasmInputs(
  workspaceRoot: string,
  root: string,
): ({ runtime: string } | { env: string })[] {
  const presence = wasmBindgenVariables.map(
    (name) => `if [ -n "\${${name}+x}" ]; then echo '${name} set'; else echo '${name} unset'; fi`,
  );
  return [
    ...wasmBindgenVariables.map((env) => ({ env })),
    {
      runtime: recordedInput(
        root,
        "wasm-build",
        "wasm-bindgen",
        [
          `{ cd ${shellQuote(workspaceRoot)} && wasm-bindgen --version; } 2>/dev/null || ${unrepeatableValue}`,
          ...presence,
          "true",
        ].join("; "),
      ),
    },
  ];
}
