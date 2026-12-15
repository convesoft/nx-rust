import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FixtureWorkspace } from "./workspace";

export const nxVersion: string = JSON.parse(
  readFileSync(require.resolve("nx/package.json"), "utf8"),
).version;

export function patchInspector(workspace: FixtureWorkspace, patch: string): void {
  workspace.useNx(nxVersion);
  const module = join(workspace.root, "node_modules/nx/dist/src/hasher/hash-plan-inspector.js");
  const source = readFileSync(module, "utf8");
  unlinkSync(module); // Break the hard link to the installed Nx.
  writeFileSync(module, `${source}\n${patch}\n`);
}

/** Creates a hard-linked copy of the installed `nx` package reporting `version`, with sibling node_modules linked. */
export function fakeNxPackage(directory: string, version: string): string {
  const real = realpathSync(dirname(require.resolve("nx/package.json")));
  const modules = join(directory, "node_modules");
  mkdirSync(modules, { recursive: true });
  for (const folder of lookupFolders(real)) {
    linkPackages(folder, modules, ["nx"]);
  }
  const copy = join(modules, "nx");
  linkTree(real, copy);
  const packageJson = join(copy, "package.json");
  const content = JSON.parse(readFileSync(packageJson, "utf8"));
  unlinkSync(packageJson); // Break hard link before rewriting.
  writeFileSync(packageJson, `${JSON.stringify({ ...content, version }, null, 2)}\n`);
  return copy;
}

function lookupFolders(packageFolder: string): string[] {
  const folders: string[] = [];
  for (let dir = dirname(packageFolder); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      folders.push(join(dir, "node_modules"));
    }
  }
  return folders.filter((folder) => existsSync(folder));
}

function linkPackages(source: string, destination: string, skip: string[] = []): void {
  for (const entry of readdirSync(source)) {
    if (entry.startsWith(".") || skip.includes(entry)) continue;
    if (entry.startsWith("@")) {
      mkdirSync(join(destination, entry), { recursive: true });
      linkPackages(join(source, entry), join(destination, entry));
    } else if (!lstatSync(join(destination, entry), { throwIfNoEntry: false })) {
      symlinkSync(join(source, entry), join(destination, entry));
    }
  }
}

function linkTree(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      linkTree(from, to);
    } else if (entry.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to);
    } else {
      try {
        linkSync(from, to);
      } catch {
        copyFileSync(from, to);
      }
    }
  }
}
