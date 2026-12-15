import { formatList, pushMap } from "../common";
import { CargoWorkspace, describeWorkspaces } from "./discovery";
import { nxIgnoreRules } from "./nx-internals";
import { folderInside } from "./real-path";

type CargoDirectoryRole = "build" | "artifact";

// @mara implements REQ-DIAGNOSTICS
export function unignoredDirectoryWarnings(
  workspaces: readonly CargoWorkspace[],
  workspaceRoot: string,
): Map<CargoWorkspace, string[]> {
  const directories = new Map<
    string,
    { roles: Set<CargoDirectoryRole>; workspaces: CargoWorkspace[]; written: Set<string> }
  >();
  for (const workspace of workspaces) {
    const { build_directory: build, target_directory: artifact } = workspace.report;
    const found: [CargoDirectoryRole, unknown][] = [
      ["build", build],
      ["artifact", artifact],
    ];
    for (const [role, path] of found) {
      const folder = typeof path === "string" ? folderInside(path, workspaceRoot) : undefined;
      if (folder === undefined || folder.path === ".") {
        continue;
      }
      const entry = directories.get(folder.path) ?? {
        roles: new Set(),
        workspaces: [],
        written: new Set(),
      };
      entry.roles.add(role);
      if (folder.written !== undefined) {
        entry.written.add(folder.written);
      }
      if (!entry.workspaces.includes(workspace)) {
        entry.workspaces.push(workspace);
      }
      directories.set(folder.path, entry);
    }
  }
  const warnings = new Map<CargoWorkspace, string[]>();
  const ignores = directories.size === 0 ? undefined : nxIgnoreRules(workspaceRoot);
  if (ignores === undefined) {
    return warnings;
  }
  for (const [directory, { roles, workspaces: owners, written }] of directories) {
    if (ignores(directory)) {
      continue;
    }
    const role = roles.size === 2 ? "build and artifact directory" : `${[...roles][0]} directory`;
    const through = written.size === 0 ? "" : ` (reached through ${formatList([...written])})`;
    const message = [
      `nx-rust: ${directory}${through}, Cargo's ${role} of ${describeWorkspaces(owners.map((owner) => owner.root))}, lies inside the repository, and no .gitignore or .nxignore leaves it out of the files that Nx reads.`,
      "Nx then hashes every file that Cargo writes there, counts those inside a project's folder among the project's files, so that a build can change the cache keys of its tasks, and hands nx-rust the Cargo.toml files that `cargo package` leaves there.",
      `Add the line /${directory}/ to the .gitignore at the repository root.`,
    ].join("\n");
    for (const owner of owners) {
      pushMap(warnings, owner, message);
    }
  }
  return warnings;
}
