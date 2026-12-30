import { common, createLowlight } from "lowlight";
import type { ChangeLine } from "./lines.js";

const grammar = createLowlight(common);
const registered = new Set(grammar.listLanguages());
const languages: Record<string, string> = {
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  go: "go",
  html: "xml",
  xml: "xml",
  svg: "xml",
  css: "css",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  sh: "bash",
  bash: "bash",
  sql: "sql",
  rb: "ruby",
  swift: "swift",
};
const blockComments = new Set(
  "c cpp csharp css go java javascript kotlin rust swift typescript".split(" "),
);

/** Past this many characters a file or diff stays plain: colouring it makes too many elements. */
export const MAX_COLOUR_CHARS = 300_000;

/** A run of text, or a coloured span around more of them. */
export type Piece = string | { name: string; pieces: Piece[] };

export function languageOf(path: string): string | undefined {
  const base = path.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const extension = base.slice(dot + 1).toLowerCase();
  const language = languages[extension];
  return language !== undefined && registered.has(language) ? language : undefined;
}

type Token = ReturnType<typeof grammar.highlight>["children"][number];

/** Cuts a token tree at its newlines, opening the spans around a cut again on the next line. */
export function splitLines(tokens: Token[]): Piece[][] {
  const lines: Piece[][] = [[]];
  const open: { name: string; pieces: Piece[] }[] = [];
  const add = (piece: Piece) => (open.at(-1)?.pieces ?? lines.at(-1)!).push(piece);
  const visit = (token: Token) => {
    if (token.type === "text") {
      token.value.split("\n").forEach((part, index) => {
        if (index > 0) {
          lines.push([]);
          const names = open.splice(0).map((span) => span.name);
          for (const name of names) {
            const span = { name, pieces: [] };
            add(span);
            open.push(span);
          }
        }
        if (part !== "") add(part);
      });
    } else if (token.type === "element") {
      const classes = token.properties.className;
      const span = { name: Array.isArray(classes) ? classes.join(" ") : "", pieces: [] };
      add(span);
      open.push(span);
      token.children.forEach(visit);
      open.pop();
    }
  };
  tokens.forEach(visit);
  return lines;
}

/**
 * A hunk can start inside a block comment or a docstring whose opening it does not show. The guess
 * only looks at the hunk: a comment is closed before one is opened, or the first line reads like the
 * middle of a comment; the first triple quote of Python reads like a closing one. Template literals
 * and raw strings are not guessed. Returns the opening to put in front.
 */
export function missingOpening(language: string, lines: string[]): string {
  if (blockComments.has(language)) {
    const first = lines.find((line) => line.trim() !== "")?.trim() ?? "";
    if (/^\*(\s|\/|$)/.test(first)) return "/*";
    for (const line of lines) {
      const text = line.trim();
      if (text.startsWith("*/")) return "/*";
      if (text.includes("/*")) return "";
      if (text.endsWith("*/")) return "/*";
    }
  } else if (language === "python") {
    let previous = "";
    for (const line of lines) {
      const found = /"""|'''/.exec(line);
      if (found === null) {
        previous = line.trim() || previous;
        continue;
      }
      const before = line.slice(0, found.index);
      if (line.slice(found.index + 3).trim() !== "") return "";
      if (before.trim() === "") {
        return previous === "" || previous.startsWith("#") || /[:([{,=\\+]$/.test(previous)
          ? ""
          : found[0];
      }
      return /[\p{L}\p{N}.!?)\]`]$/u.test(before) &&
        !/(^|[^\p{L}\p{N}_])[rbuf]{1,2}$/iu.test(before)
        ? found[0]
        : "";
    }
  }
  return "";
}

function highlight(language: string, text: string): Piece[][] {
  return splitLines(grammar.highlight(language, text).children);
}

/**
 * Colours for each row, or null where the row stays plain. `whole` is the full file that the rows
 * number into. Without it, each hunk's old side and new side are read as one text each.
 */
export function colourRows(
  path: string,
  rows: ChangeLine[],
  whole: string | null,
): (Piece[] | null)[] {
  const colours: (Piece[] | null)[] = rows.map(() => null);
  const language = languageOf(path);
  if (language === undefined) return colours;
  if (whole !== null) {
    if (whole.length > MAX_COLOUR_CHARS) return colours;
    const lines = highlight(language, whole);
    return rows.map((row) =>
      row.kind === "note" ? null : (lines[(row.new ?? row.old ?? 0) - 1] ?? null),
    );
  }
  if (rows.reduce((total, row) => total + row.text.length + 1, 0) > MAX_COLOUR_CHARS) {
    return colours;
  }
  let hunk: number[] = [];
  const flush = () => {
    // The new side goes last, so that it colours the lines both sides have.
    for (const side of ["old", "new"] as const) {
      const indexes = hunk.filter((index) => rows[index]![side] !== null);
      if (indexes.length === 0) continue;
      const texts = indexes.map((index) => rows[index]!.text);
      const opening = rows[indexes[0]!]![side]! > 1 ? missingOpening(language, texts) : "";
      const lines = highlight(language, (opening ? [opening, ...texts] : texts).join("\n"));
      if (opening) lines.shift();
      indexes.forEach((row, line) => (colours[row] = lines[line] ?? null));
    }
    hunk = [];
  };
  rows.forEach((row, index) => {
    if (row.kind === "hunk") flush();
    else if (row.kind !== "note") hunk.push(index);
  });
  flush();
  return colours;
}
