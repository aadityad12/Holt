import { Terminal, type IDisposable, type ITerminalOptions } from "@xterm/xterm";
import { activateLink } from "./links.js";

/**
 * What the terminal must never do for the program in it. The clipboard addon
 * is not loaded, and the two ways an agent could still reach the clipboard
 * are closed here:
 *
 * - OSC 52 (`ESC ] 52 ; c ; <base64> BEL`) is swallowed.
 * - tmux's passthrough (`ESC P tmux ; ... ESC \`) is swallowed too, so the
 *   agent cannot tunnel an OSC 52 through it. The stream sanitizer below
 *   handles doubled ESC bytes before xterm parses the sequence.
 *
 * The clipboard is written to only by the Copy selection button.
 */
export function installTerminalGuards(term: Pick<Terminal, "parser">): IDisposable[] {
  return [
    term.parser.registerOscHandler(52, () => true),
    term.parser.registerDcsHandler({ final: "t" }, () => true),
  ];
}

export const TERMINAL_FONT_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

/** The terminal with the guards on. `activateLink` is the only way a link opens. */
export function createGuardedTerminal(options: ITerminalOptions = {}): Terminal {
  const term = new Terminal({
    cols: 80,
    rows: 24,
    scrollback: 5000,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: 14,
    cursorBlink: true,
    convertEol: false,
    // Allows Option-drag selection on macOS while tmux mouse mode is enabled.
    macOptionClickForcesSelection: true,
    // OSC 8 links (`ESC ] 8 ; ; url ST`) go through the same check as printed ones.
    linkHandler: {
      activate: (_event, text) => {
        activateLink(text);
      },
      allowNonHttpProtocols: false,
    },
    ...options,
  });
  installTerminalGuards(term);
  return term;
}

const SANITIZER_TARGETS: readonly (readonly number[])[] = [
  [0x1b, 0x5d, 0x35, 0x32, 0x3b],
  [0x9d, 0x35, 0x32, 0x3b],
  [0xc2, 0x9d, 0x35, 0x32, 0x3b],
  [0x1b, 0x50, 0x74, 0x6d, 0x75, 0x78, 0x3b],
  [0x90, 0x74, 0x6d, 0x75, 0x78, 0x3b],
  [0xc2, 0x90, 0x74, 0x6d, 0x75, 0x78, 0x3b],
];

/**
 * Best-effort stream sanitizer that removes clipboard (OSC 52) and tmux
 * passthrough (`DCS tmux;`) controls before xterm parses them. xterm's own
 * OSC 52 / DCS handlers and the absence of the clipboard addon remain the
 * backstop for unusual prefix encodings.
 */
export class TerminalStreamSanitizer {
  private prefix: number[] = [];
  private mode: "normal" | "osc" | "tmux" = "normal";
  private escape = false;
  private utf8Remaining = 0;
  private bodyUtf8Remaining = 0;
  private bodyC2 = false;

  reset(): void {
    this.prefix = [];
    this.mode = "normal";
    this.escape = false;
    this.utf8Remaining = 0;
    this.bodyUtf8Remaining = 0;
    this.bodyC2 = false;
  }

  write(data: Uint8Array): Uint8Array {
    const output: number[] = [];
    const normal = (byte: number): void => {
      if (this.prefix.length === 0 && this.utf8Remaining > 0 && byte >= 0x80 && byte <= 0xbf) {
        this.utf8Remaining -= 1;
        output.push(byte);
        return;
      }
      if (this.prefix.length === 0) {
        this.utf8Remaining =
          byte >= 0xc2 && byte <= 0xdf
            ? 1
            : byte >= 0xe0 && byte <= 0xef
              ? 2
              : byte >= 0xf0 && byte <= 0xf4
                ? 3
                : 0;
      }
      if (
        this.prefix.length === 0 &&
        byte !== 0x1b &&
        byte !== 0x90 &&
        byte !== 0x9d &&
        byte !== 0xc2
      ) {
        output.push(byte);
        return;
      }
      this.prefix.push(byte);
      const matches = SANITIZER_TARGETS.filter((target) =>
        this.prefix.every((value, index) => target[index] === value),
      );
      if (matches.length === 0) {
        const pending = this.prefix;
        this.prefix = [];
        output.push(pending[0]!);
        for (const rest of pending.slice(1)) normal(rest);
      } else if (matches.some((target) => target.length === this.prefix.length)) {
        this.mode = this.prefix.includes(0x5d) || this.prefix.includes(0x9d) ? "osc" : "tmux";
        this.prefix = [];
        this.utf8Remaining = 0;
        this.bodyUtf8Remaining = 0;
        this.bodyC2 = false;
      }
    };
    for (const byte of data) {
      if (this.mode === "normal") {
        normal(byte);
        continue;
      }
      if (this.escape) {
        this.escape = false;
        if (byte === 0x5c) {
          this.mode = "normal";
          continue;
        }
        if (byte === 0x1b && this.mode === "tmux") {
          // Doubled ESC inside tmux passthrough stays swallowed.
          continue;
        }
        // Any other ESC-prefixed byte aborts the control string, matching xterm.
        this.mode = "normal";
        this.bodyUtf8Remaining = 0;
        this.bodyC2 = false;
        normal(0x1b);
        normal(byte);
        continue;
      }
      if (this.bodyUtf8Remaining > 0) {
        if (byte >= 0x80 && byte <= 0xbf) {
          this.bodyUtf8Remaining -= 1;
          if (this.bodyC2 && byte === 0x9c) this.mode = "normal";
          this.bodyC2 = false;
          continue;
        }
        this.bodyUtf8Remaining = 0;
        this.bodyC2 = false;
      }
      if (byte === 0x18 || byte === 0x1a) {
        // CAN / SUB immediately abort OSC and DCS strings in ECMA-48 / xterm.
        this.mode = "normal";
      } else if (byte === 0x9c || (byte === 0x07 && this.mode === "osc")) {
        this.mode = "normal";
      } else if (byte === 0x1b) {
        this.escape = true;
      } else if (byte >= 0xc2 && byte <= 0xf4) {
        this.bodyUtf8Remaining = byte <= 0xdf ? 1 : byte <= 0xef ? 2 : 3;
        this.bodyC2 = byte === 0xc2;
      }
    }
    return Uint8Array.from(output);
  }
}
