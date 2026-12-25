import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

// Include the link name so two links, such as those of rustfmt files, cannot swap targets
// without changing the key.
// @mara implements REQ-INPUT-FILES
const file = process.argv[2];
const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
// The single fallback outside the repository can include a user's home path.
process.stdout.write(JSON.stringify([isAbsolute(file) ? basename(file) : file, digest]));
