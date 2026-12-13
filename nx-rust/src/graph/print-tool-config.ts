import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Include the link name so two rustfmt targets cannot swap configurations
// without changing the key.
// @mara implements REQ-INPUT-FILES
const file = process.argv[2];
const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
process.stdout.write(JSON.stringify([file, digest]));
