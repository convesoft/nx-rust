import { transformFileSync } from "@swc/core";
import { cpSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginPackageDirectory, pluginSourceEntry } from "./fixtures";
import { testRunFolder } from "./test-run";

// Prefixed with `NX_` so `testEnvironment` keeps it out of child fixture commands.
const compiledPluginVariable = "NX_RUST_TEST_COMPILED_PLUGIN";

function compileTree(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      compileTree(from, to);
    } else if (entry.name.endsWith(".ts")) {
      if (entry.name.endsWith(".spec.ts") || entry.name.endsWith(".test.ts")) continue;
      const { code } = transformFileSync(from, {
        jsc: { parser: { syntax: "typescript" }, target: "es2021" },
        module: { type: "commonjs" },
        sourceMaps: "inline",
      });
      writeFileSync(`${to.slice(0, -3)}.js`, code);
    } else {
      cpSync(from, to);
    }
  }
}

/** Pre-compiles the plugin once per test run with `@swc/core` so fixture Nx processes skip per-process TS compilation. */
export function compilePlugin(): void {
  const run = testRunFolder();
  if (run === undefined) {
    throw new Error("compilePlugin needs the folder of a test run (startTestRun).");
  }
  const destination = join(run, "plugin");
  mkdirSync(destination, { recursive: true });
  compileTree(join(pluginPackageDirectory, "src"), join(destination, "src"));
  for (const file of ["package.json", "executors.json", "generators.json"]) {
    cpSync(join(pluginPackageDirectory, file), join(destination, file));
  }
  symlinkSync(
    join(pluginPackageDirectory, "..", "node_modules"),
    join(destination, "node_modules"),
    "dir",
  );
  process.env[compiledPluginVariable] = destination;
}

export function pluginPackage(): string {
  const compiled = process.env[compiledPluginVariable];
  return compiled && existsSync(compiled) ? compiled : pluginPackageDirectory;
}

export function pluginEntry(): string {
  const folder = pluginPackage();
  return folder === pluginPackageDirectory ? pluginSourceEntry : join(folder, "src", "index.js");
}

export function loadsCompiledPlugin(): boolean {
  return pluginPackage() !== pluginPackageDirectory;
}
