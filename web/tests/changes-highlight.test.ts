import { describe, expect, it } from "vitest";
import {
  colourRows,
  languageOf,
  MAX_COLOUR_CHARS,
  missingOpening,
  splitLines,
  type Piece,
} from "../src/changes/highlight.js";
import { diffLines, wholeLines } from "../src/changes/lines.js";

const span = (name: string, children: unknown[]) =>
  ({ type: "element", tagName: "span", properties: { className: [name] }, children }) as never;
const text = (value: string) => ({ type: "text", value }) as never;

const plain = (pieces: Piece[]): string =>
  pieces.map((piece) => (typeof piece === "string" ? piece : plain(piece.pieces))).join("");

/** Names of the spans around the first run of text that holds `needle`. */
function around(pieces: Piece[] | null | undefined, needle: string): string[] | undefined {
  for (const piece of pieces ?? []) {
    if (typeof piece === "string") {
      if (piece.includes(needle)) return [];
    } else {
      const inside = around(piece.pieces, needle);
      if (inside) return [piece.name, ...inside];
    }
  }
  return undefined;
}

describe("splitLines", () => {
  it("keeps nested spans on every line they cross", () => {
    const lines = splitLines([span("outer", [text("a\nb"), span("inner", [text("c\nd")])])]);
    expect(lines).toEqual([
      [{ name: "outer", pieces: ["a"] }],
      [{ name: "outer", pieces: ["b", { name: "inner", pieces: ["c"] }] }],
      [{ name: "outer", pieces: [{ name: "inner", pieces: ["d"] }] }],
    ]);
  });

  it("keeps empty lines, CRLF text and a last line without a newline", () => {
    expect(splitLines([text("a\r\n\nb")]).map(plain)).toEqual(["a\r", "", "b"]);
    expect(splitLines([text("a\n")]).map(plain)).toEqual(["a", ""]);
    expect(splitLines([])).toEqual([[]]);
  });
});

describe("colourRows", () => {
  it("colours every line of a comment, docstring, template and raw string", () => {
    for (const [path, source, needle, name] of [
      ["a.cpp", "/**\n * @brief Adds.\n\n * two\n */\nint a;", "two", "hljs-comment"],
      ["a.py", 'def f():\n    """One.\n\n    two\n    """\n', "two", "hljs-string"],
      ["a.ts", "const a = `one\ntwo`;", "two", "hljs-string"],
      ["a.cpp", 'auto a = R"(one\ntwo)";', "two", "hljs-string"],
    ] as const) {
      const rows = wholeLines(source, [], false);
      const colours = colourRows(path, rows, source);
      const index = rows.findIndex((row) => row.text.includes(needle));
      expect(around(colours[index], needle), path + source).toContain(name);
      expect(colours.map((line) => plain(line!))).toEqual(rows.map((row) => row.text));
    }
  });

  it("reads the old and new side of a hunk each as one text", () => {
    const rows = diffLines("@@ -1,3 +1,3 @@\n-/*\n+// x\n int a;\n-*/\n+int b;\n");
    const colours = colourRows("a.c", rows, null);
    const of = (kind: string, needle: string) =>
      around(colours[rows.findIndex((r) => r.kind === kind && r.text.includes(needle))], needle);
    // Line `int a;` is inside the comment on the old side only; it takes the new side's colours.
    expect(of("context", "int")).toContain("hljs-type");
    expect(of("remove", "*/")).toContain("hljs-comment");
    expect(of("add", "int")).toContain("hljs-type");
    expect(colours[0]).toBeNull();
  });

  it("finds a block comment that a later hunk starts inside", () => {
    const rows = diffLines(
      "@@ -1 +1 @@\n-int a;\n+int b;\n@@ -20,3 +20,3 @@\n   return in words\n-  old\n+  new for\n   */\n int c;\n",
    );
    const colours = colourRows("a.cpp", rows, null);
    for (const needle of ["return", "old", "new for"]) {
      const index = rows.findIndex((row) => row.text.includes(needle));
      expect(around(colours[index], needle), needle).toContain("hljs-comment");
      expect(plain(colours[index]!)).toBe(rows[index]!.text);
    }
    expect(around(colours.at(-1), "int")).toContain("hljs-type");
  });

  it("maps the rows of a whole file with removed lines and of a deleted file", () => {
    const diff = diffLines("@@ -2 +1,0 @@\n-gone\n");
    const rows = wholeLines("/*\ntwo */\n", diff, false);
    expect(colourRows("a.c", rows, "/*\ntwo */\n").map((line) => line && plain(line))).toEqual(
      rows.map((row) => (row.kind === "note" ? null : row.text)),
    );
    const deleted = wholeLines("/*\ntwo */", [], true);
    expect(around(colourRows("a.c", deleted, "/*\ntwo */")[1], "two")).toContain("hljs-comment");
  });

  it("stays plain for an unknown language, extensionless names, and past the limit", () => {
    const long = "int a;\n".repeat(MAX_COLOUR_CHARS / 7 + 1);
    const rows = wholeLines(long, [], false);
    expect(colourRows("a.cpp", rows, long).every((line) => line === null)).toBe(true);
    expect(colourRows("a.cpp", rows, null).every((line) => line === null)).toBe(true);
    expect(colourRows("a.unknown", rows.slice(0, 1), null)).toEqual([null]);
    expect(languageOf("Makefile")).toBeUndefined();
    expect(languageOf("go")).toBeUndefined();
    expect(languageOf(".js")).toBeUndefined();
    expect(languageOf("dir/main.go")).toBe("go");
  });
});

describe("missingOpening", () => {
  it.each([
    ["cpp", ["   * @param a  One.", "int f();"], "/*"],
    ["cpp", ["  text", "  more */", "int a;"], "/*"],
    ["cpp", ["*ptr = 0;", "int a; /* b */"], ""],
    ["typescript", ['  include: ["**/*.ts"],', "};"], ""],
    ["python", ["    Returns the total.", '    """', "    return 1"], '"""'],
    ["python", ["    the total.'''"], "'''"],
    ["python", ["def f():", '    """', "    Docs."], ""],
    ["python", ['    x = """', "text"], ""],
    ["python", ['    """One line."""'], ""],
    ["python", ['    return f"""', "text"], ""],
    ["ruby", ["*/"], ""],
  ])("%s %j", (language, lines, opening) => {
    expect(missingOpening(language, lines)).toBe(opening);
  });
});
