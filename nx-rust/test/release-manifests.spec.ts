import type { Tree } from "@nx/devkit";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { parsePackageSpec } from "../src/release/manifests";
import { readTreeText } from "../src/release/places";
import { requirementChange } from "../src/release/requirements";
import { elementKey, replaceStrings, scanStrings } from "../src/release/toml-edit";

// Checks how the version actions edit a manifest and what they make of a
// requirement, without
// Nx: release-version.spec.ts runs them through `nx release version`.

/** Every `Cargo.toml` of the fixtures, by path relative to the fixtures folder. */
function fixtureManifests(): [string, string][] {
  const root = join(__dirname, "fixtures");
  const manifests: [string, string][] = [];
  const visit = (folder: string) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== "target") {
        visit(path);
      } else if (entry.name === "Cargo.toml") {
        manifests.push([path, readFileSync(join(root, path), "utf8")]);
      }
    }
  };
  visit("");
  return manifests;
}

// Layouts that a TOML writer would change, each with every string kind and
// place that the scanner has to get past.
const unusual: [string, string][] = [
  [
    "comments, CRLF and no final newline",
    [
      "﻿# A comment # with hashes",
      "[package] # after a header",
      'name = "a" # "not a string"',
      "version = '0.1.0'",
      "authors = [ # comment",
      '  "x <x@example.com>", # ] in a comment',
      "  'y',",
      "]",
      "",
      "[dependencies]",
      'b = { path = "../b", version = "^0.1", features = ["x", "y]"] }',
      "c.path = '../c'",
      'c.version = """0.1.0"""',
    ].join("\r\n"),
  ],
  [
    "tables, quoted and dotted keys",
    [
      "[ package ]",
      'name = "a"',
      'version = "0.1.0"',
      "",
      "[target.'cfg(unix)'.dependencies.d]",
      "path = '../d'",
      'version = "=0.1.0"',
      "",
      '[target."x86_64-unknown-linux-gnu".dev-dependencies]',
      'e = { path = "../e" , version = "~0.1"}',
      "",
      "[[bin]]",
      'name = "tool"',
      'path = "src/main.rs"',
      "",
      "[[bin]]",
      'name = "other"',
    ].join("\n"),
  ],
  [
    "escapes, multi-line strings and other values",
    [
      "[package]",
      'name = "a\\u0062"',
      'version = "0.1.0"',
      'description = """',
      'A crate with ""quotes"" \\',
      '    and a line ending backslash"""""',
      "license = '''",
      "MIT OR Apache-2.0'''",
      "publish = false",
      'rust-version = "1.91"',
      "",
      "[package.metadata.x]",
      "date = 1979-05-27 07:32:00Z",
      "number = +1_000",
      "float = 6.626e-34",
      "inline = { a = { b = 'c' }, d = [1, [2, 3]] }",
    ].join("\n"),
  ],
];

/** The strings that smol-toml reads outside arrays, by path. */
function stringsOutsideArrays(document: unknown, path: string[] = []): Map<string, string> {
  const strings = new Map<string, string>();
  if (typeof document === "string") {
    strings.set(JSON.stringify(path), document);
  } else if (
    typeof document === "object" &&
    document !== null &&
    !Array.isArray(document) &&
    !(document instanceof Date)
  ) {
    for (const [key, value] of Object.entries(document)) {
      for (const [inner, string] of stringsOutsideArrays(value, [...path, key])) {
        strings.set(inner, string);
      }
    }
  }
  return strings;
}

describe("scanning a manifest for its strings", () => {
  it.each([...fixtureManifests(), ...unusual])(
    "finds in %s every string that TOML reads outside arrays, at its place",
    (_name, text) => {
      const scanned = scanStrings(text);
      const found = new Map(
        scanned
          .filter((string) => !string.path.includes(elementKey))
          .map((string) => [JSON.stringify(string.path), string.value]),
      );

      expect(found).toEqual(stringsOutsideArrays(parse(text)));
      for (const string of scanned) {
        expect(text.slice(string.start, string.start + string.delimiter.length)).toBe(
          string.delimiter,
        );
        expect(text.slice(string.end - string.delimiter.length, string.end)).toBe(string.delimiter);
      }
    },
  );
});

describe("replacing strings in a manifest", () => {
  it("changes only the characters of the strings, and keeps their quotes", () => {
    const [, text] = unusual[0];

    const edited = replaceStrings(text, [
      { path: ["package", "version"], value: "0.2.0" },
      { path: ["dependencies", "b", "version"], value: "^0.2.0" },
      { path: ["dependencies", "c", "version"], value: "0.2.0" },
    ]);

    expect(edited).toBe(
      text
        .replace("version = '0.1.0'", "version = '0.2.0'")
        .replace('version = "^0.1"', 'version = "^0.2.0"')
        .replace('c.version = """0.1.0"""', 'c.version = """0.2.0"""'),
    );
  });

  it("finds a string through quoted keys, table headers with spaces and target tables", () => {
    const [, text] = unusual[1];

    const edited = replaceStrings(text, [
      { path: ["package", "version"], value: "0.2.0" },
      { path: ["target", "cfg(unix)", "dependencies", "d", "version"], value: "=0.2.0" },
      {
        path: ["target", "x86_64-unknown-linux-gnu", "dev-dependencies", "e", "version"],
        value: "~0.2.0",
      },
    ]);

    expect(edited).toBe(
      text
        .replace('version = "0.1.0"', 'version = "0.2.0"')
        .replace('version = "=0.1.0"', 'version = "=0.2.0"')
        .replace('version = "~0.1"', 'version = "~0.2.0"'),
    );
  });
});

describe("what becomes of a requirement on a crate whose version changes", () => {
  it.each([
    ["0.1.0", "0.1.4", true, { kind: "keep" }],
    ["^0.1", "0.2.0", true, { kind: "rewrite", requirement: "^0.2.0" }],
    [">=0.1, <0.2", "0.1.4", true, { kind: "keep-other" }],
    [">=0.1, <0.2", "0.2.0", true, { kind: "fail", leaves: true }],
    ["^0.1", "0.1.4", false, { kind: "rewrite", requirement: "^0.1.4" }],
    ["0.1.0", "0.2.0-rc.1", true, { kind: "rewrite", requirement: "0.2.0-rc.1" }],
  ])(
    "%s with the new version %s, preserving matching requirements %s",
    (requirement, newVersion, preserve, change) => {
      expect(requirementChange(requirement, newVersion, preserve)).toEqual(change);
    },
  );
});

describe("reading a package ID specification", () => {
  it.each([
    ["base", { name: "base" }],
    ["base@0.1", { name: "base", version: "0.1" }],
    [
      "path+file:///repo/crates/base#0.1.0",
      { url: "path+file:///repo/crates/base", name: "base", version: "0.1.0" },
    ],
    ["*", undefined],
  ])("%s", (spec, parts) => {
    expect(parsePackageSpec(spec)).toEqual(parts);
  });
});

describe("reading and writing the files of a release", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "nx-rust-release-files-"));
    root = join(base, "repo");
    mkdirSync(join(root, "linked"), { recursive: true });
    mkdirSync(join(root, "crate"));
    writeFileSync(join(root, "linked", "manifest.toml"), 'version = "0.1.0"\n');
    symlinkSync("../linked/manifest.toml", join(root, "crate", "Cargo.toml"));
    symlinkSync("linked", join(root, "folder"));
    writeFileSync(join(base, "outside.toml"), 'version = "0.1.0"\n');
    symlinkSync("../outside.toml", join(root, "outside.toml"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  // Nx's own tree, as nx release version hands it to the version actions.
  function nxTree(): Tree {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { FsTree } = require("nx/src/generators/tree");
    return new FsTree(root, false);
  }

  // The message of the ReleaseError that `read` throws.

  it("reads a file through a link as Nx's tree holds what the link leads to", () => {
    const tree = nxTree();
    tree.write("linked/manifest.toml", 'version = "0.2.0"\n');
    expect(readTreeText(tree, "crate/Cargo.toml")).toBe('version = "0.2.0"\n');
  });
});
