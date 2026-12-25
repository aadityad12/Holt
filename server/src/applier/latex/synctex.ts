/**
 * From a place in the PDF to lines of the LaTeX, with the SyncTeX file that the sandboxed
 * compile left beside it. A hostile document can write what it likes in there, so the file is
 * only ever read as numbers, and what comes out is a range of lines that Holt checks again.
 */
import { gunzipSync } from "node:zlib";
import type { ApplierLines, ApplierLinesRequest } from "@holt/shared";
import { groupEnd, next, skipSpace, splitDocument } from "./template.js";
import { latexText } from "./text.js";

const MAX_UNPACKED = 64 * 1024 * 1024;
/** TeX's scaled points in one point of a PDF. */
const UNITS_PER_POINT = (65_536 * 72.27) / 72;
/** How far apart a line of text and a place on it may be, in points. */
const SAME_LINE = 3;
/** Longer passages are taken as SyncTeX gives them. */
const MAX_NARROWED = 120;

interface Point {
  page: number;
  x: number;
  y: number;
  line: number;
}

/** Every place whose line of the document (`main.tex`) SyncTeX knows. */
function readPoints(file: Buffer): Point[] {
  let text: string;
  try {
    text = gunzipSync(file, { maxOutputLength: MAX_UNPACKED }).toString("latin1");
  } catch {
    return [];
  }
  const tag = /^Input:(\d+):(?:.*\/)?main\.tex$/m.exec(text)?.[1];
  const points: Point[] = [];
  let page = 0;
  for (const row of text.split("\n")) {
    if (row.startsWith("{")) page = Number(row.slice(1));
    // Spaces, kerns, math and empty boxes. A full box has the line its paragraph ended on.
    const match = /^[gkxhvr$](\d+),(\d+):(-?\d+),(-?\d+)/.exec(row);
    if (match === null || match[1] !== tag) continue;
    points.push({
      page,
      line: Number(match[2]),
      x: Number(match[3]) / UNITS_PER_POINT,
      y: Number(match[4]) / UNITS_PER_POINT,
    });
  }
  return points;
}

/** The lines strictly between `\begin{document}` and `\end{document}`, from 1. */
export function contentLines(source: string): ApplierLines | undefined {
  const parts = splitDocument(source);
  if (parts === undefined) return undefined;
  const count = (text: string): number => text.split("\n").length;
  const start = count(parts.layout) + 1;
  const end = count(parts.layout + parts.content) - 1;
  return end < start ? undefined : { start, end };
}

/** `lines`, and every command around them whose parts go over more than one line. */
function wholeCommands(source: string, lines: ApplierLines): ApplierLines {
  let { start, end } = lines;
  let line = 1;
  for (let at = 0; at < source.length;) {
    const after = next(source, at);
    if (source[at] === "\\") {
      let close = after;
      for (;;) {
        const part = skipSpace(source, close);
        const found = groupEnd(source, part) ?? groupEnd(source, part, "[");
        if (found === undefined) break;
        close = found;
      }
      const last = line + source.slice(at, close).split("\n").length - 1;
      if (line <= lines.end && last >= lines.start && last > line) {
        start = Math.min(start, line);
        end = Math.max(end, last);
      }
      // Nothing after this line can reach back to the passage.
      if (line > lines.end) break;
    }
    line += source.slice(at, after).split("\n").length - 1;
    at = after;
  }
  return { start, end };
}

const words = (text: string): Set<string> =>
  new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [],
  );

/** The fewest lines that hold as many of the highlighted words as all of them do. */
function withTheWords(
  source: readonly string[],
  { start, end }: ApplierLines,
  text: string,
): ApplierLines | undefined {
  const wanted = words(text);
  const held = source
    .slice(start - 1, end)
    .map((line) => [...words(latexText(line))].filter((word) => wanted.has(word)));
  const most = new Set(held.flat()).size;
  if (most === 0) return undefined;
  let best: ApplierLines | undefined;
  for (let from = 0; from < held.length; from += 1) {
    const found = new Set<string>();
    for (let to = from; to < held.length; to += 1) {
      for (const word of held[to] ?? []) found.add(word);
      if (found.size < most) continue;
      if (best === undefined || to - from < best.end - best.start) {
        best = { start: start + from, end: start + to };
      }
      break;
    }
  }
  return best;
}

/** The lines a highlighted passage comes from, or undefined when that cannot be told. */
export function linesOf(
  synctex: Buffer,
  source: string,
  { from, to, text }: ApplierLinesRequest,
): ApplierLines | undefined {
  const content = contentLines(source);
  if (content === undefined) return undefined;
  const points = readPoints(synctex);
  const isOn = (point: Point, place: typeof from): boolean =>
    point.page === place.page && Math.abs(point.y - place.y) <= SAME_LINE;
  const isBelow = (point: Point, place: typeof from): boolean =>
    point.page > place.page || (point.page === place.page && point.y > place.y);
  // The word itself leaves no trace, only what stands before and after it does.
  const before = points
    .filter((point) => isOn(point, from) && point.x <= from.x + 1)
    .reduce<Point | undefined>((a, b) => (a === undefined || b.x > a.x ? b : a), undefined);
  const after = points
    .filter((point) => isOn(point, to) && point.x >= to.x - 1)
    .reduce<Point | undefined>((a, b) => (a === undefined || b.x < a.x ? b : a), undefined);
  const inside = points.filter((point) => {
    if (isOn(point, from) && point.x < from.x - 1) return false;
    if (isOn(point, to) && point.x > to.x + 1) return false;
    return (isOn(point, from) || isBelow(point, from)) && (isOn(point, to) || !isBelow(point, to));
  });
  const lines = [before, after, ...inside]
    .flatMap((point) => (point === undefined ? [] : [point.line]))
    .filter((line) => line >= content.start && line <= content.end);
  if (lines.length === 0) return undefined;
  const near = {
    start: lines.reduce((a, b) => Math.min(a, b)),
    end: lines.reduce((a, b) => Math.max(a, b)),
  };
  const whole = wholeCommands(source, near);
  const wide = {
    start: Math.max(content.start, whole.start),
    end: Math.min(content.end, whole.end),
  };
  if (wide.end - wide.start >= MAX_NARROWED) return wide;
  // Without one of its words it is text a command of the layout makes.
  return withTheWords(source.split("\n"), wide, text) ?? near;
}
