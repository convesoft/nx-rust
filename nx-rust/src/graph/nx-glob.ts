import { loadNxNative, type MatchGlobPaths } from "../compatibility/nx-bridge";

/** Matches one glob segment against a folder name (returns `true` if uncertain). */
export type SegmentMatcher = (segment: string, name: string) => boolean;

const matchers = new Map<string, SegmentMatcher>();

// @mara implements REQ-INPUT-FILES
export function nxSegmentMatcher(workspaceRoot: string): SegmentMatcher {
  let matcher = matchers.get(workspaceRoot);
  if (matcher === undefined) {
    const match = nativeMatch(workspaceRoot);
    matcher =
      match === undefined
        ? globSegmentMatches
        : (segment, name) => {
            try {
              // Append a dummy trailing segment so Nx treats `segment` as a non-final folder segment.
              return match([`${segment}/x`], [`${name}/x`])[0] !== false;
            } catch {
              return true;
            }
          };
    matchers.set(workspaceRoot, matcher);
  }
  return matcher;
}

function nativeMatch(workspaceRoot: string): MatchGlobPaths | undefined {
  try {
    return loadNxNative(workspaceRoot).matchGlobPaths;
  } catch {
    return undefined;
  }
}

export function globSegmentMatches(segment: string, name: string): boolean {
  if (/[(){}]/.test(segment)) {
    return true;
  }
  let source = "";
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index];
    if (character === "\\" && index + 1 < segment.length) {
      source += escapeRegExp(segment[++index]);
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[") {
      const end = classEnd(segment, index);
      if (end === undefined) {
        source += "\\[";
      } else {
        const body = segment.slice(index + 1, end);
        const negated = body.startsWith("!") || body.startsWith("^");
        const members = (negated ? body.slice(1) : body).replace(/[\]\\^[]/g, (c) => `\\${c}`);
        source += `[${negated ? "^" : ""}${members}]`;
        index = end;
      }
    } else {
      source += escapeRegExp(character);
    }
  }
  try {
    return new RegExp(`^${source}$`).test(name);
  } catch {
    return true;
  }
}

/** Unescapes a literal fileset segment matching Nx's `literal_segment`; returns `undefined` for patterns. */
export function literalSegment(segment: string): string | undefined {
  if (segment === "" || !/[*?[\]{}()!+@\\]/.test(segment)) {
    return segment === "" ? undefined : segment;
  }
  let name = "";
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index];
    if (character === "\\") {
      if (index + 1 >= segment.length) {
        return undefined;
      }
      name += segment[++index];
    } else if ("!+@".includes(character) && segment[index + 1] !== "(") {
      name += character;
    } else if ("*?[]{}()!+@".includes(character)) {
      return undefined;
    } else {
      name += character;
    }
  }
  return name === "." || name === ".." ? undefined : name;
}

function classEnd(segment: string, open: number): number | undefined {
  let index = open + 1;
  if (segment[index] === "!" || segment[index] === "^") {
    index++;
  }
  if (segment[index] === "]") {
    index++;
  }
  for (; index < segment.length; index++) {
    if (segment[index] === "\\") {
      index++;
    } else if (segment[index] === "]") {
      return index;
    }
  }
  return undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, (character) => `\\${character}`);
}
