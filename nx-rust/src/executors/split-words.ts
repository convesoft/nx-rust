export type SplitProblem = "unterminated-quote" | "trailing-backslash";

export class SplitError extends Error {
  constructor(readonly problem: SplitProblem) {
    super(problem === "unterminated-quote" ? "a quote is not closed" : "it ends in a backslash");
    this.name = "SplitError";
  }
}

const blanks = new Set([" ", "\t", "\n"]);
// Characters escaped by `\` inside double quotes per POSIX; `\` before others is literal.
const escapedInDoubleQuotes = new Set(["$", "`", '"', "\\", "\n"]);

// POSIX shell word splitting without expansion; throws SplitError on unclosed quotes or trailing `\`.
// @mara implements REQ-INFERRED-TARGETS
export function splitWords(value: string): string[] {
  const words: string[] = [];
  let word = "";
  // Empty quotes still produce an empty word.
  let inWord = false;
  let index = 0;
  while (index < value.length) {
    const character = value[index];
    if (blanks.has(character)) {
      if (inWord) {
        words.push(word);
        word = "";
        inWord = false;
      }
      index++;
    } else if (character === "\\") {
      if (index + 1 >= value.length) throw new SplitError("trailing-backslash");
      const next = value[index + 1];
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
      index += 2;
    } else if (character === "'") {
      const end = value.indexOf("'", index + 1);
      if (end === -1) throw new SplitError("unterminated-quote");
      word += value.slice(index + 1, end);
      inWord = true;
      index = end + 1;
    } else if (character === '"') {
      index++;
      let closed = false;
      while (index < value.length) {
        const inner = value[index];
        if (inner === '"') {
          closed = true;
          index++;
          break;
        }
        if (
          inner === "\\" &&
          index + 1 < value.length &&
          escapedInDoubleQuotes.has(value[index + 1])
        ) {
          if (value[index + 1] !== "\n") word += value[index + 1];
          index += 2;
        } else {
          word += inner;
          index++;
        }
      }
      if (!closed) throw new SplitError("unterminated-quote");
      inWord = true;
    } else {
      word += character;
      inWord = true;
      index++;
    }
  }
  if (inWord) words.push(word);
  return words;
}
