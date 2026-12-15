import { resolve } from "node:path";
import { messageOf } from "../common";
import { repositoryFolder } from "../graph/real-path";
import { DirectoryReportError, reportedDirectories } from "./directories";
import { pickedTriples, pickText } from "./target-triples";

// Runtime input for cached `build`/`doc`: prints picked triples and repo-relative artifact folder.
// @mara implements REQ-CACHE-OUTPUTS
function printArtifactFolders(): void {
  const repositoryRoot = process.cwd();
  const workspaceRoot = resolve(repositoryRoot, process.argv[2] ?? ".");
  let artifacts: { inside: boolean; path: string };
  try {
    const directories = reportedDirectories(workspaceRoot, {
      ...process.env,
      RUSTUP_AUTO_INSTALL: "0",
    });
    artifacts = repositoryFolder(directories.artifact, repositoryRoot);
  } catch (error) {
    // Include Cargo's stderr after the reason so executor warnings preserve Cargo's message.
    const stderr = error instanceof DirectoryReportError ? error.stderr.trim() : "";
    process.stderr.write(`${messageOf(error)}\n${stderr === "" ? "" : `${stderr}\n`}`);
    process.exitCode = 1;
    return;
  }
  const triples = pickText(pickedTriples(workspaceRoot, process.env));
  const directory = artifacts.inside
    ? `artifacts ${artifacts.path}`
    : "artifacts outside the repository";
  process.stdout.write(`${triples}\n${directory}\n`);
}

printArtifactFolders();
