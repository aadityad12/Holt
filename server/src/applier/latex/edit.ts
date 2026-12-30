/**
 * A model's edit of a few lines of a document. The rest of the document is the owner's: it
 * stays the same byte for byte, and an edit that would change what other lines mean, such as
 * one that leaves a brace open, is refused.
 */
import type { ApplierLines } from "@holt/shared";
import { contentLines } from "./synctex.js";
import {
  applyModelOutput,
  environmentName,
  groupEnd,
  next,
  skipSpace,
  type TemplateProblem,
} from "./template.js";

export type EditResult =
  /** The document with the edit in it, and the new text of the lines. */
  { ok: true; source: string; after: string } | { ok: false; reason: string };

const BEYOND = "The edit would change more than the highlighted lines.";

const ZERO_ARG_COMMANDS = new Set([
  "\\LaTeX",
  "\\TeX",
  "\\ldots",
  "\\dots",
  "\\cdots",
  "\\par",
  "\\newline",
  "\\hfill",
  "\\vfill",
  "\\noindent",
  "\\smallskip",
  "\\medskip",
  "\\bigskip",
  "\\quad",
  "\\qquad",
  "\\space",
  "\\today",
  "\\item",
]);

/** The text of `lines`, or undefined when they are not inside the document's content. */
export function linesText(source: string, { start, end }: ApplierLines): string | undefined {
  const content = contentLines(source);
  if (content === undefined || start < content.start || end > content.end || end < start) {
    return undefined;
  }
  return source
    .split("\n")
    .slice(start - 1, end)
    .join("\n");
}

/** What a piece of text opens without closing it, closes without opening it, and ends on. */
function outline(text: string): string {
  const open: string[] = [];
  let isMath = false;
  let last = "";
  for (let at = 0; at < text.length;) {
    const after = next(text, at);
    const char = text[at] ?? "";
    const token = text.slice(at, after);
    const environment = /^\\(?:begin|end)$/.test(token) ? environmentName(text, at) : undefined;
    if (char === "$") isMath = !isMath;
    else if (char === "{" || environment !== undefined || char === "}") {
      const closes =
        char === "}" ? "{" : token === "\\end" ? `\\begin ${environment ?? ""}` : undefined;
      if (closes !== undefined && open.at(-1) === closes) open.pop();
      else open.push(environment === undefined ? char : `${token} ${environment}`);
    }
    // A trailing `%` suppresses the newline boundary with the next line, so it stays tracked.
    // Zero-argument symbol/spacing commands do not consume tokens from the following line.
    if (char === "%") last = "%";
    else if (/^\\[A-Za-z]/.test(token)) last = ZERO_ARG_COMMANDS.has(token) ? "" : token;
    else if (!/\s/.test(char)) last = "";
    if (environment !== undefined) {
      at = groupEnd(text, skipSpace(text, after)) ?? after;
      last = "";
    } else at = after;
  }
  return JSON.stringify([open, isMath, last]);
}

/** The commands that take their parts from both sides of the end of line `end`. */
function reaching(source: string, end: number): string {
  let boundary = -1;
  for (let line = 0; line < end; line += 1) boundary = source.indexOf("\n", boundary + 1);
  const found: string[] = [];
  for (let at = 0; at < boundary; at = next(source, at)) {
    if (source[at] !== "\\") continue;
    let close = next(source, at);
    let inside = 0;
    for (;;) {
      const start = skipSpace(source, close);
      const part = groupEnd(source, start) ?? groupEnd(source, start, "[");
      if (part === undefined) break;
      if (start < boundary) inside += 1;
      close = part;
    }
    if (close > boundary) found.push(`${source.slice(at, next(source, at))} ${String(inside)}`);
  }
  return JSON.stringify(found);
}

/** What the layout check says of `source`, held against the document the owner has. */
function layoutProblems(owner: string, source: string): TemplateProblem[] {
  const result = applyModelOutput(owner, source);
  return result.ok ? [] : result.problems;
}

/** `source` with `lines` replaced by `replacement`; '' takes them out. */
export function replaceLines(source: string, lines: ApplierLines, replacement: string): EditResult {
  const before = linesText(source, lines);
  if (before === undefined) return { ok: false, reason: BEYOND };
  const after = replacement.replace(/\r\n?/g, "\n").replace(/^(?:[^\S\n]*\n)+|\s+$/g, "");
  const all = source.split("\n");
  const added = after === "" ? [] : after.split("\n");
  const edited = [...all.slice(0, lines.start - 1), ...added, ...all.slice(lines.end)].join("\n");
  if (outline(before) !== outline(after)) return { ok: false, reason: BEYOND };
  // The owner may have written what a model may not. Only what the edit adds counts.
  const known = layoutProblems(source, source).map(({ message }) => message);
  for (const { message } of layoutProblems(source, edited)) {
    const at = known.indexOf(message);
    if (at < 0) return { ok: false, reason: message };
    known.splice(at, 1);
  }
  if (reaching(source, lines.end) !== reaching(edited, lines.start - 1 + added.length)) {
    return { ok: false, reason: BEYOND };
  }
  return { ok: true, source: edited, after };
}

/** Where `text` now is, when a newer version still has exactly these lines, and once. */
export function findLines(source: string, text: string): ApplierLines | undefined {
  const content = contentLines(source);
  if (content === undefined) return undefined;
  const all = source.split("\n");
  const wanted = text.split("\n");
  const found: ApplierLines[] = [];
  for (let start = content.start; start + wanted.length - 1 <= content.end; start += 1) {
    if (wanted.every((line, index) => all[start - 1 + index] === line)) {
      found.push({ start, end: start + wanted.length - 1 });
    }
  }
  return found.length === 1 ? found[0] : undefined;
}
