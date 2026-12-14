import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import * as ts from "typescript";

// No diagnostic carries an error code. No string in the plugin's sources, where every
// message the plugin prints is written, holds a code where a message would
// carry one. A word such as ISO8601 elsewhere in a string is no code.

const sources = join(__dirname, "..", "src");

/** Capital letters followed by at least three digits, with or without a dash, as in NXR001, E0001 or NXR-001. */
const token = String.raw`[A-Z]{1,5}-?\d{3,}`;

/** Such a token where a message carries a code. */
const codeInMessage = new RegExp(
  [
    // At the start, before a dash: "NXR001 - nx-rust could not …".
    String.raw`^\s*(${token})\s+[-–—]\s`,
    // Before a colon: "NXR001: nx-rust could not …".
    String.raw`\b(${token}):`,
    // In brackets: "[E0001] the crate …".
    String.raw`\[(${token})\]`,
    // After "error" or "warning": "error NXR001", "error[E0001]".
    String.raw`\b(?:[Ee]rror|ERROR|[Ww]arning|WARNING)\s*\[?(${token})\b`,
  ].join("|"),
  "g",
);

/** The error codes in `text`. */
function errorCodes(text: string): string[] {
  return [...text.matchAll(codeInMessage)].map(
    (match) => match.slice(1).find((group) => group !== undefined) ?? match[0],
  );
}

/** The text of every string and template literal in a TypeScript file, comments left out. */
function literals(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const texts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      texts.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      texts.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return texts;
}

// @mara enforces ADR-NO-ERROR-CODES
describe("the plugin's messages", () => {
  const files = readdirSync(sources, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts"))
    .map((path) => join(sources, path));

  it("carry no error code", () => {
    const found = files.flatMap((file) =>
      literals(file).flatMap((text) =>
        errorCodes(text).map((code) => `${relative(sources, file)}: ${code}`),
      ),
    );

    expect(found).toEqual([]);
  });
});
