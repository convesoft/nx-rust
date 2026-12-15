/**
 * Evaluates a Cargo version requirement against `version`, or returns `undefined`
 * for pre-releases or unsupported syntax.
 */
// @mara implements REQ-DEPENDENCY-EDGES
export function satisfies(req: string, version: string): boolean | undefined {
  const parsed = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (!parsed) {
    return undefined;
  }
  const v: Triple = [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])];
  let result = true;
  for (const comparator of req.split(",").map((part) => part.trim())) {
    const range = rangeOf(comparator);
    if (range === undefined) {
      return undefined;
    }
    result &&= compare(v, range.min) >= 0 && (range.max === undefined || compare(v, range.max) < 0);
  }
  return result;
}

type Triple = [number, number, number];
interface Range {
  min: Triple;
  max?: Triple;
}

const wildcard = /^[*xX]$/;

function rangeOf(comparator: string): Range | undefined {
  const match = /^(\^|~|=|>=|<=|>|<)?\s*([^\s]+)$/.exec(comparator);
  if (!match) {
    return undefined;
  }
  const [, op = "", text] = match;
  const parts = text.split(".");
  if (parts.length > 3) {
    return undefined;
  }
  const numbers: number[] = [];
  let wild = false;
  for (const part of parts) {
    if (wildcard.test(part)) {
      wild = true;
    } else if (/^\d+$/.test(part) && !wild) {
      numbers.push(Number(part));
    } else {
      return undefined;
    }
  }
  if (wild) {
    // Cargo reads `*`, `1.*` and `1.2.*` like `=` with fewer numbers.
    return op === "" ? partialRange("=", numbers) : undefined;
  }
  return partialRange(op === "" ? "^" : op, numbers);
}

function bump(exact: Triple, at: number): Triple {
  return at === 0
    ? [exact[0] + 1, 0, 0]
    : at === 1
      ? [exact[0], exact[1] + 1, 0]
      : [exact[0], exact[1], exact[2] + 1];
}

function partialRange(op: string, n: number[]): Range | undefined {
  const exact: Triple = [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0];
  if (op === "=") {
    return n.length === 0 ? { min: [0, 0, 0] } : { min: exact, max: bump(exact, n.length - 1) };
  }
  if (n.length === 0) {
    return undefined;
  }
  switch (op) {
    case "^": {
      const at = exact[0] > 0 || n.length === 1 ? 0 : exact[1] > 0 || n.length === 2 ? 1 : 2;
      return { min: exact, max: bump(exact, at) };
    }
    case "~":
      return { min: exact, max: bump(exact, n.length === 1 ? 0 : 1) };
    case ">":
      return { min: bump(exact, n.length - 1) };
    case ">=":
      return { min: exact };
    case "<":
      return { min: [0, 0, 0], max: exact };
    case "<=":
      return { min: [0, 0, 0], max: bump(exact, n.length - 1) };
    default:
      return undefined;
  }
}

function compare(a: Triple, b: Triple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
