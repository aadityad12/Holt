/**
 * Turns a raw terminal transcript into text that can be kept: escape sequences
 * and control characters are removed, then credentials are replaced.
 * `redactText` removes loaded secrets (`rememberSecret`) and the token shapes
 * it already knows. The patterns below cover the rest of a terminal log.
 */
import { REDACTED, redactText } from "../redact.js";

const EXTRA_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]+/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Authorization:\s*Bearer\s+\S+/gi,
  /(?:Set-)?Cookie:[^\r\n]*/gi,
];

/** `export GITHUB_TOKEN=abc` becomes `export GITHUB_TOKEN=[redacted]`. */
const ENV_ASSIGNMENT =
  /(^|[\s;'"?&])([A-Z0-9_]+)=(?:"(?:[^"\\\r\n]|\\[^\r\n])*"?|'[^'\r\n]*'?|[^\s&;"']*)/gi;

/**
 * Removes terminal escapes and control characters. Newlines and tabs stay.
 * CSI, OSC, DCS (and the other string sequences) and a lone ESC are dropped.
 */
export function stripTerminalControls(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      i = skipEscape(text, i);
      continue;
    }
    // The 8-bit CSI (U+009B) is the same as ESC [.
    if (code === 0x9b) {
      i = skipCsi(text, i + 1) - 1;
      continue;
    }
    if (code === 0x0a || code === 0x09) {
      out += text[i];
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += text[i];
  }
  return out;
}

/** Index just after the escape that starts at `i` (which is ESC). */
function skipEscape(text: string, i: number): number {
  const next = text[i + 1];
  if (next === undefined) {
    return i;
  }
  if (next === "[") {
    return skipCsi(text, i + 2) - 1;
  }
  if (next === "]") {
    return skipUntilSt(text, i + 2, true) - 1;
  }
  // DCS, SOS, PM, APC: ESC P / X / ^ / _ through ST.
  if (next === "P" || next === "X" || next === "^" || next === "_") {
    return skipUntilSt(text, i + 2, false) - 1;
  }
  let end = i + 1;
  while (end < text.length && text.charCodeAt(end) >= 0x20 && text.charCodeAt(end) <= 0x2f)
    end += 1;
  return Math.min(end, text.length - 1);
}

/** The index after a CSI final byte. `from` is the first byte after CSI. */
function skipCsi(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    i += 1;
    if (code >= 0x40 && code <= 0x7e) {
      return i;
    }
  }
  return i;
}

/**
 * The index after an OSC or DCS. OSC also ends at BEL. `from` is the first
 * byte of the payload.
 */
function skipUntilSt(text: string, from: number, bell: boolean): number {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (bell && code === 0x07) {
      return i + 1;
    }
    if (code === 0x1b && text[i + 1] === "\\") {
      return i + 2;
    }
    // 8-bit ST.
    if (code === 0x9c) {
      return i + 1;
    }
    i += 1;
  }
  return i;
}

function redactEnvAssignments(text: string): string {
  return text.replace(ENV_ASSIGNMENT, (match, prefix: string, name: string) => {
    if (!/(?:TOKEN|SECRET|PASSWORD|KEY)/i.test(name)) return match;
    return `${prefix}${name}=${REDACTED}`;
  });
}

/** The transcript text with escapes removed and credentials replaced by `[redacted]`. */
export function redactTranscript(raw: string): string {
  let text = redactText(stripTerminalControls(raw));
  text = redactPrivateKeys(text);
  for (const pattern of EXTRA_PATTERNS) {
    text = text.replace(pattern, REDACTED);
  }
  return redactEnvAssignments(text);
}

/** Scan once, including incomplete keys, without backtracking across the transcript. */
function redactPrivateKeys(text: string): string {
  const begin = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
  const end = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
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
