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
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Authorization:\s*Bearer\s+\S+/gi,
  /^Cookie:.*$/gim,
];

/** `export GITHUB_TOKEN=abc` becomes `export GITHUB_TOKEN=[redacted]`. */
const ENV_ASSIGNMENT =
  /(^|[\s;'"])([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY))=(?:"[^"]*"|'[^']*'|\S*)/g;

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
    if (code < 0x20 || code === 0x7f) {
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
  return i + 1;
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
  return text.replace(ENV_ASSIGNMENT, (_match, prefix: string, name: string) => {
    return `${prefix}${name}=${REDACTED}`;
  });
}

/** The transcript text with escapes removed and credentials replaced by `[redacted]`. */
export function redactTranscript(raw: string): string {
  let text = redactText(stripTerminalControls(raw));
  for (const pattern of EXTRA_PATTERNS) {
    text = text.replace(pattern, REDACTED);
  }
  return redactEnvAssignments(text);
}
