import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

// Include the link name so two links, such as those of rustfmt files, cannot swap targets
// without changing the key.
// @mara implements REQ-INPUT-FILES
const [, , file, known] = process.argv;
const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
// With the daemon, the graph can be older than an edit that Nx does not see, and
// lack inputs that the new content names, such as a file that it includes.
if (known !== undefined && known !== digest) {
  throw new Error(
    `${file} has changed since Nx created the project graph. Run \`nx reset\` so that nx-rust reads it again.`,
  );
}
// The single fallback outside the repository can include a user's home path.
process.stdout.write(JSON.stringify([isAbsolute(file) ? basename(file) : file, digest]));
