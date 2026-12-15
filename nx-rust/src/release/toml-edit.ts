import { parse } from "smol-toml";
import { isRecord } from "../common";

export interface TomlString {
  path: readonly string[];
  start: number;
  end: number;
  delimiter: '"' | "'" | '"""' | "'''";
  value: string;
}

export interface StringEdit {
  path: readonly string[];
  value: string;
}

export class TomlEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlEditError";
  }
}

// Sentinel for array-of-tables elements (e.g. `[[bin]]`); no valid TOML key can equal it.
export const elementKey = "\u0000[]";

const simpleEscapes: Record<string, string> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};

// Replaces strings in place without touching any other character, then re-parses with smol-toml
// to verify only the requested values changed.
// @mara implements REQ-RELEASE
export function replaceStrings(text: string, edits: readonly StringEdit[]): string {
  if (edits.length === 0) {
    return text;
  }
  const before = parseDocument(text);
  const strings = scanStrings(text);
  const located = edits.map((edit) => {
    const matches = strings.filter((string) => samePath(string.path, edit.path));
    if (matches.length !== 1) {
      throw new TomlEditError(`there is no single string at ${dotted(edit.path)}`);
    }
    const [string] = matches;
    if (valueAt(before, edit.path) !== string.value) {
      throw new TomlEditError(`the string at ${dotted(edit.path)} was not read as TOML reads it`);
    }
    return { string, value: edit.value };
  });
  let result = text;
  for (const { string, value } of [...located].sort((a, b) => b.string.start - a.string.start)) {
    const token = `${string.delimiter}${quoted(value, string)}${string.delimiter}`;
    result = result.slice(0, string.start) + token + result.slice(string.end);
  }
  const expected = parseDocument(text);
  for (const edit of edits) {
    setValueAt(expected, edit.path, edit.value);
  }
  if (JSON.stringify(parseDocument(result)) !== JSON.stringify(expected)) {
    throw new TomlEditError("the edit would change more than the strings it was asked to");
  }
  return result;
}

export function scanStrings(text: string): TomlString[] {
  return new Scanner(text).document();
}

// Minimal TOML scanner to locate string offsets (smol-toml does not report source spans).
class Scanner {
  private pos = 0;
  private readonly strings: TomlString[] = [];

  constructor(private readonly text: string) {}

  document(): TomlString[] {
    if (this.text.charCodeAt(0) === 0xfeff) {
      this.pos = 1;
    }
    let table: string[] = [];
    for (;;) {
      this.skipBlank();
      if (this.pos >= this.text.length) {
        return this.strings;
      }
      if (this.text[this.pos] === "[") {
        const arrayOfTables = this.text.startsWith("[[", this.pos);
        this.pos += arrayOfTables ? 2 : 1;
        this.skipSpaces();
        const keys = this.key();
        this.skipSpaces();
        this.expect(arrayOfTables ? "]]" : "]");
        table = arrayOfTables ? [...keys, elementKey] : keys;
      } else {
        this.assignment(table);
      }
      this.endOfLine();
    }
  }

  private assignment(prefix: string[] | undefined): void {
    const keys = this.key();
    this.skipSpaces();
    this.expect("=");
    this.skipSpaces();
    this.value(prefix === undefined ? undefined : [...prefix, ...keys]);
  }

  private value(path: string[] | undefined): void {
    const start = this.pos;
    const ch = this.text[this.pos];
    let delimiter: TomlString["delimiter"];
    let value: string;
    if (this.text.startsWith('"""', this.pos)) {
      delimiter = '"""';
      value = this.multiLineString('"""');
    } else if (this.text.startsWith("'''", this.pos)) {
      delimiter = "'''";
      value = this.multiLineString("'''");
    } else if (ch === '"') {
      delimiter = '"';
      value = this.basicString();
    } else if (ch === "'") {
      delimiter = "'";
      value = this.literalString();
    } else if (ch === "[") {
      this.delimited("]", () => this.value(undefined));
      return;
    } else if (ch === "{") {
      // Newlines and comments are allowed inside inline tables (TOML 1.1).
      this.delimited("}", () => this.assignment(path));
      return;
    } else {
      if ((this.match(/[^,\]}#\r\n]*/y) ?? "").trim() === "") {
        this.fail("a value");
      }
      return;
    }
    if (path !== undefined) {
      this.strings.push({ path, start, end: this.pos, delimiter, value });
    }
  }

  private delimited(close: "]" | "}", item: () => void): void {
    this.pos += 1;
    for (;;) {
      this.skipBlank();
      if (this.text[this.pos] === close) {
        this.pos += 1;
        return;
      }
      item();
      this.skipBlank();
      if (this.text[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      this.expect(close);
      return;
    }
  }

  private key(): string[] {
    const keys = [this.simpleKey()];
    for (;;) {
      const save = this.pos;
      this.skipSpaces();
      if (this.text[this.pos] !== ".") {
        this.pos = save;
        return keys;
      }
      this.pos += 1;
      this.skipSpaces();
      keys.push(this.simpleKey());
    }
  }

  private simpleKey(): string {
    if (this.text[this.pos] === '"') {
      return this.basicString();
    }
    if (this.text[this.pos] === "'") {
      return this.literalString();
    }
    const bare = this.match(/[A-Za-z0-9_-]+/y);
    if (bare === undefined) {
      this.fail("a key");
    }
    return bare;
  }

  private basicString(): string {
    this.pos += 1;
    let value = "";
    for (;;) {
      const char = this.text[this.pos];
      if (char === undefined || char === "\n" || char === "\r") {
        this.fail('a closing "');
      }
      if (char === '"') {
        this.pos += 1;
        return value;
      }
      if (char === "\\") {
        value += this.escape();
      } else {
        value += char;
        this.pos += 1;
      }
    }
  }

  private literalString(): string {
    const raw = this.match(/'[^\r\n']*'/y);
    if (raw === undefined) {
      this.fail("a closing '");
    }
    return raw.slice(1, -1);
  }

  private multiLineString(delimiter: '"""' | "'''"): string {
    this.pos += 3;
    // A newline immediately after the opening delimiter is trimmed.
    this.match(/\r?\n/y);
    const quote = delimiter[0];
    let value = "";
    for (;;) {
      if (this.pos >= this.text.length) {
        this.fail(`a closing ${delimiter}`);
      }
      if (this.text.startsWith(delimiter, this.pos)) {
        // Up to two extra quotes immediately before the closing delimiter belong to the value.
        let quotes = 0;
        while (this.text[this.pos + quotes] === quote) {
          quotes += 1;
        }
        value += quote.repeat(Math.min(quotes - 3, 2));
        this.pos += quotes;
        return value;
      }
      const char = this.text[this.pos];
      if (char === "\\" && delimiter === '"""') {
        if (this.match(/\\[ \t]*\r?\n[ \t\r\n]*/y) === undefined) {
          value += this.escape();
        }
      } else {
        value += char;
        this.pos += 1;
      }
    }
  }

  private escape(): string {
    const char = this.text[this.pos + 1];
    if (char !== undefined && char in simpleEscapes) {
      this.pos += 2;
      return simpleEscapes[char];
    }
    const digits = char === "x" ? 2 : char === "u" ? 4 : char === "U" ? 8 : 0;
    const hex = this.text.slice(this.pos + 2, this.pos + 2 + digits);
    if (digits === 0 || !new RegExp(`^[0-9A-Fa-f]{${digits}}$`).test(hex)) {
      this.fail("an escape sequence");
    }
    this.pos += 2 + digits;
    return String.fromCodePoint(Number.parseInt(hex, 16));
  }

  private match(re: RegExp): string | undefined {
    re.lastIndex = this.pos;
    const matched = re.exec(this.text);
    if (matched === null) {
      return undefined;
    }
    this.pos += matched[0].length;
    return matched[0];
  }

  private skipSpaces(): void {
    this.match(/[ \t]*/y);
  }

  private skipBlank(): void {
    this.match(/(?:[ \t]+|#[^\r\n]*|\r?\n)*/y);
  }

  private endOfLine(): void {
    this.match(/[ \t]*(?:#[^\r\n]*)?/y);
    if (this.pos < this.text.length && this.match(/\r?\n/y) === undefined) {
      this.fail("the end of the line");
    }
  }

  private expect(token: string): void {
    if (!this.text.startsWith(token, this.pos)) {
      this.fail(`"${token}"`);
    }
    this.pos += token.length;
  }

  private fail(expected: string): never {
    const line = this.text.slice(0, this.pos).split("\n").length;
    throw new TomlEditError(`expected ${expected} on line ${line}`);
  }
}

function parseDocument(text: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new TomlEditError(
      `the text is no valid TOML (${(error as Error).message.split("\n")[0]})`,
    );
  }
}

function valueAt(document: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = document;
  for (const key of path) {
    if (!isRecord(value)) {
      return undefined;
    }
    value = value[key];
  }
  return value;
}

function setValueAt(
  document: Record<string, unknown>,
  path: readonly string[],
  value: string,
): void {
  const parent = valueAt(document, path.slice(0, -1));
  if (!isRecord(parent)) {
    throw new TomlEditError(`there is no table at ${dotted(path.slice(0, -1))}`);
  }
  parent[path[path.length - 1]] = value;
}

function quoted(value: string, string: TomlString): string {
  const chars = [...value];
  if (string.delimiter === "'" || string.delimiter === "'''") {
    if (chars.some((char) => char === "'" || isControl(char))) {
      throw new TomlEditError(
        `the value ${JSON.stringify(value)} cannot be written between ${string.delimiter} at ${dotted(string.path)}`,
      );
    }
    return value;
  }
  return chars
    .map((char) =>
      char === "\\" || char === '"'
        ? `\\${char}`
        : isControl(char)
          ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
          : char,
    )
    .join("");
}

function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function dotted(path: readonly string[]): string {
  return path
    .map((key) =>
      key === elementKey ? "[]" : /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key),
    )
    .join(".");
}
