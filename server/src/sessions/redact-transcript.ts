/**
 * Turns a raw terminal transcript into text that can be kept: escape sequences
 * and control characters are removed, then credentials are replaced.
 * `redactText` removes loaded secrets (`rememberSecret`) and the token shapes
 * it already knows. The patterns below cover the rest of a terminal log.
 *
 * A transcript may be 32 MiB, so the work is done in pieces and the event loop
 * gets a turn between them.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { REDACTED, redactText } from "../redact.js";

/** About how many characters are processed between two turns of the event loop. */
const CHUNK_CHARS = 256 * 1024;

/** The most assignments looked at between two turns, for a line with very many. */
const ASSIGNMENTS_PER_TURN = 50_000;

/** The longest OSC or DCS string that is dropped as one. */
const MAX_CONTROL_STRING = 64 * 1024;

/** None of these spans a line, so they run over a few whole lines at a time. */
const LINE_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]+/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:Bearer|token|Basic|Digest|ApiKey)[ \t]+)?[^\s"']+/gi,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:Set-)?Cookie:[^\r\n]*/gi,
];

/** `NAME=` at the start of a word, a query parameter or a quoted string. */
const ASSIGNMENT = /(?<=^|[\s;'"?&=(){},:|<>$`])([A-Z0-9_-]+)=/gi;
/** The value after it, matched where the `=` ended. */
const VALUE =
  /\\+["'][^"'\\\r\n]*(?:\\+["'])?|"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"?|'[^'\r\n]*'?|[^\s&;"']*/y;
/** A variable or parameter of one of these names holds a credential. */
const SECRET_NAME = /TOKEN|SECRET|PASS|PWD|AUTH|CREDENTIAL|KEY/i;

/** CSI finals that move the cursor along a line, and to another line. */
const ALONG_LINE = "CDGHIZaf`";
const TO_ANOTHER_LINE = "ABEFSTde";

interface Skipped {
  /** The index of the first character after the sequence. */
  next: number;
  /** What keeps the words on both sides of it apart. */
  gap: string;
}

/** The index of the first match of `pattern` at or after `from`, searched once. */
function finder(text: string, pattern: RegExp): (from: number) => RegExpExecArray | null {
  let found: RegExpExecArray | null | undefined;
  return (from) => {
    if (found === undefined || (found !== null && found.index < from)) {
      pattern.lastIndex = from;
      found = pattern.exec(text);
    }
    return found;
  };
}

/** The sequence that follows CSI. `from` is the first byte after CSI. */
function skipCsi(text: string, from: number): Skipped {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // A sequence that was never finished does not take the next line with it.
    if (code === 0x0a) {
      break;
    }
    i += 1;
    if (code >= 0x40 && code <= 0x7e) {
      const final = text[i - 1]!;
      const gap = ALONG_LINE.includes(final) ? " " : TO_ANOTHER_LINE.includes(final) ? "\n" : "";
      return { next: i, gap };
    }
  }
  return { next: i, gap: "" };
}

/** The transcript without escapes and control characters, a piece at a time. */
function* strippedPieces(text: string): Generator<string, void> {
  // eslint-disable-next-line no-control-regex -- the controls are what is looked for.
  const special = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
  // OSC also ends at BEL. Neither goes on past its line.
  // eslint-disable-next-line no-control-regex -- the controls are what is looked for.
  const oscEnd = finder(text, /\x07|\x1b\\|\x9c|\n/g);
  // eslint-disable-next-line no-control-regex -- the controls are what is looked for.
  const stringEnd = finder(text, /\x1b\\|\x9c|\n/g);

  /** After an OSC or DCS; one with no end drops only what opened it. */
  const skipString = (from: number, find: typeof oscEnd): Skipped => {
    const end = find(from);
    if (end === null || end[0] === "\n" || end.index - from > MAX_CONTROL_STRING) {
      return { next: from, gap: "" };
    }
    return { next: end.index + end[0].length, gap: "" };
  };

  const skipEscape = (at: number): Skipped => {
    const next = text[at + 1];
    if (next === "[") return skipCsi(text, at + 2);
    if (next === "]") return skipString(at + 2, oscEnd);
    // DCS, SOS, PM, APC: ESC P / X / ^ / _ through ST.
    if (next === "P" || next === "X" || next === "^" || next === "_") {
      return skipString(at + 2, stringEnd);
    }
    let end = at + 1;
    while (end < text.length && text.charCodeAt(end) >= 0x20 && text.charCodeAt(end) <= 0x2f) {
      end += 1;
    }
    const final = text.charCodeAt(end);
    if (!(final >= 0x30 && final <= 0x7e)) return { next: end, gap: "" };
    // Index, next line and reverse index.
    const moves = end === at + 1 && (next === "D" || next === "E" || next === "M");
    return { next: end + 1, gap: moves ? "\n" : "" };
  };

  let out = "";
  let from = 0;
  let yielded = 0;
  for (;;) {
    special.lastIndex = from;
    const found = special.exec(text);
    if (found === null) {
      yield out + text.slice(from);
      return;
    }
    const at = found.index;
    out += text.slice(from, at);
    const code = text.charCodeAt(at);
    let skipped: Skipped = { next: at + 1, gap: "" };
    if (code === 0x1b) {
      skipped = skipEscape(at);
    } else if (code === 0x9b) {
      // The 8-bit CSI is the same as ESC [.
      skipped = skipCsi(text, at + 1);
    } else if (code === 0x0d && text[at + 1] !== "\n") {
      skipped.gap = "\n";
    }
    out += skipped.gap;
    from = skipped.next;
    if (from - yielded >= CHUNK_CHARS) {
      yield out;
      out = "";
      yielded = from;
    }
  }
}

/**
 * Removes terminal escapes and control characters. Newlines and tabs stay.
 * CSI, OSC, DCS (and the other string sequences) and a lone ESC are dropped; a
 * cursor movement leaves a space or a newline in its place.
 */
export function stripTerminalControls(text: string): string {
  return [...strippedPieces(text)].join("");
}

/** One scan, without a stack, so a nested or very long line costs no more. */
async function redactAssignments(text: string): Promise<string> {
  const parts: string[] = [];
  let copied = 0;
  // Its own copy: another transcript may be scanned between two turns.
  const assignment = new RegExp(ASSIGNMENT);
  let seen = 0;
  for (let match = assignment.exec(text); match !== null; match = assignment.exec(text)) {
    seen += 1;
    if (seen % ASSIGNMENTS_PER_TURN === 0) await nextTurn();
    // The value of another name is scanned too: it may hold a secret one.
    if (!SECRET_NAME.test(match[1]!)) continue;
    const from = assignment.lastIndex;
    VALUE.lastIndex = from;
    const value = VALUE.exec(text)?.[0] ?? "";
    parts.push(text.slice(copied, from), REDACTED);
    copied = from + value.length;
    assignment.lastIndex = copied;
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

/** The transcript text with escapes removed and credentials replaced by `[redacted]`. */
export async function redactTranscript(raw: string): Promise<string> {
  const pieces: string[] = [];
  for (const piece of strippedPieces(raw)) {
    pieces.push(piece);
    await nextTurn();
  }
  let text = redactText(pieces.join(""));
  await nextTurn();
  text = redactPrivateKeys(text);
  await nextTurn();
  const done: string[] = [];
  for (let from = 0; from < text.length;) {
    const newline = text.indexOf("\n", from + CHUNK_CHARS);
    const to = newline === -1 ? text.length : newline + 1;
    let lines = text.slice(from, to);
    for (const pattern of LINE_PATTERNS) {
      lines = lines.replace(pattern, REDACTED);
    }
    done.push(await redactAssignments(lines));
    from = to;
    await nextTurn();
  }
  return done.join("");
}

/** Scan once, including incomplete keys, without backtracking across the transcript. */
function redactPrivateKeys(text: string): string {
  const begin = /-----BEGIN [A-Z0-9 -]{0,60}?PRIVATE +KEY(?: +BLOCK)?-----/g;
  const end = /-----END [A-Z0-9 -]{0,60}?PRIVATE +KEY(?: +BLOCK)?-----/g;
  let result = "";
  let cursor = 0;
  for (;;) {
    begin.lastIndex = cursor;
    const match = begin.exec(text);
    if (match === null) return result + text.slice(cursor);
    result += text.slice(cursor, match.index) + REDACTED;
    end.lastIndex = begin.lastIndex;
    const close = end.exec(text);
    if (close === null) return result;
    cursor = end.lastIndex;
  }
}
