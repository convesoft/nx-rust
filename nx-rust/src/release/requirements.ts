import { satisfies } from "../cargo/version-req";

export type RequirementChange =
  | { kind: "keep" }
  | { kind: "rewrite"; requirement: string }
  | { kind: "keep-other" }
  | { kind: "fail"; leaves: boolean };

// Bare, `^`, `~` or `=` requirements: the only forms replaceable without inventing bounds.
const rewritable =
  /^\s*(\^|~|=)?\s*\d+(?:\.\d+(?:\.\d+(?:-[0-9A-Za-z.-]+)?)?)?(?:\+[0-9A-Za-z.-]+)?\s*$/;

// @mara implements REQ-RELEASE
export function requirementChange(
  requirement: string,
  newVersion: string,
  preserveMatching: boolean,
): RequirementChange {
  const form = rewritable.exec(requirement);
  const matches = satisfies(requirement, newVersion);
  if (form === null) {
    return matches === true ? { kind: "keep-other" } : { kind: "fail", leaves: matches === false };
  }
  const rewritten = `${form[1] ?? ""}${newVersion}`;
  if (matches === true && (preserveMatching || requirement.trim() === rewritten)) {
    return { kind: "keep" };
  }
  // A pre-release on either side gives no answer; rewrite because naming the new version accepts it.
  return { kind: "rewrite", requirement: rewritten };
}
