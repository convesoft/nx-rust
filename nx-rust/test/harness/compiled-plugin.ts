import { transformFileSync } from "@swc/core";
import { cpSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginPackageDirectory, pluginSourceEntry } from "./fixtures";
import { testRunFolder } from "./test-run";

/**
 * The variable that tells the test processes where the current test run
 * keeps its compiled copy of the plugin ({@link compilePlugin}). It starts
 * with `NX_`, so that `testEnvironment` keeps it from the commands.
 */
const compiledPluginVariable = "NX_RUST_TEST_COMPILED_PLUGIN";

/** Compiles `.ts` files and copies non-`.ts` files recursively from `source` to `target`. */
function compileTree(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      compileTree(from, to);
    } else if (entry.name.endsWith(".ts")) {
      if (entry.name.endsWith(".spec.ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      const { code } = transformFileSync(from, {
        jsc: {
          parser: { syntax: "typescript" },
          target: "es2021",
        },
        module: { type: "commonjs" },
        sourceMaps: "inline",
      });
      writeFileSync(`${to.slice(0, -3)}.js`, code);
    } else {
      cpSync(from, to);
    }
  }
}

/**
 * Compiles the plugin's TypeScript source into the folder of the current
 * test run ({@link testRunFolder}), laid out as its built package, and
 * records the folder for the test processes, which then load the copy in
 * every fixture ({@link pluginPackage}). The unit tests' global setup calls
 * it, so that every run tests the source as it is, without a separate build;
 * the end of the run removes the copy with the run's folder.
 *
 * Nx would otherwise compile the source with swc in each process that loads
 * the plugin, its executors or its generators: a plugin worker, a task's
 * process, a generator. That took about 110 ms of each graph creation and
 * about 170 ms of each task.
 *
 * `@swc/core` compiles the copy in ~80 ms (versus ~1.5 s for `tsc --noCheck`),
 * targeting ES2021 CommonJS with inline source maps and without the type check,
 * which `nx build` and `nx lint` do. The commands of the fixtures enable source
 * maps, so that a stack trace of the copy names the lines of the source. Beside
 * the compiled files, the copy has what the package has: `package.json`,
 * `executors.json`, `generators.json` and the files of `src` that are not
 * TypeScript, such as the schemas. Its `node_modules` links to this
 * repository's, where the source finds the packages it loads.
 *
 * @throws {Error} When there is no test run, or swc fails to parse a file.
 */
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

/**
 * The folder of the plugin's package that the fixtures load: the copy that
 * {@link compilePlugin} compiled for the current test run, or, without one,
 * the package in this repository, whose source Nx then compiles itself.
 */
export function pluginPackage(): string {
  const compiled = process.env[compiledPluginVariable];
  return compiled && existsSync(compiled) ? compiled : pluginPackageDirectory;
}

/**
 * The plugin's entry point that the fixtures' `nx.json` names: `src/index.js`
 * of the test run's compiled copy, or {@link pluginSourceEntry} without one.
 */
export function pluginEntry(): string {
  const folder = pluginPackage();
  return folder === pluginPackageDirectory ? pluginSourceEntry : join(folder, "src", "index.js");
}

/** Whether the fixtures load the compiled copy of {@link compilePlugin}. */
export function loadsCompiledPlugin(): boolean {
  return pluginPackage() !== pluginPackageDirectory;
}
