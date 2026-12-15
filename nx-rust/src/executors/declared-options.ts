import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../common";

const packageRoot = join(__dirname, "..", "..");
let declared: ReadonlyMap<string, ReadonlySet<string>> | undefined;

// Schema property names per executor, shared between executors and Cargo metadata checks.
// @mara implements REQ-UNKNOWN-OPTIONS
export function declaredExecutorOptions(): ReadonlyMap<string, ReadonlySet<string>> {
  declared ??= readDeclaredOptions();
  return declared;
}

export function declaredOptionsOf(executor: string): ReadonlySet<string> {
  const options = declaredExecutorOptions().get(executor);
  if (options === undefined) {
    throw new Error(`executors.json in ${packageRoot} does not list ${executor}.`);
  }
  return options;
}

function readDeclaredOptions(): ReadonlyMap<string, ReadonlySet<string>> {
  const { name } = readJson(join(packageRoot, "package.json")) as { name: string };
  const { executors } = readJson(join(packageRoot, "executors.json")) as {
    executors: Record<string, { schema: string }>;
  };
  return new Map(
    Object.entries(executors).map(([executor, { schema }]) => {
      const file = join(packageRoot, schema);
      const properties = (readJson(file) as { properties?: unknown } | null)?.properties;
      if (!isRecord(properties)) {
        throw new Error(`The executor schema ${file} declares no properties.`);
      }
      return [`${name}:${executor}`, new Set(Object.keys(properties))];
    }),
  );
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}
