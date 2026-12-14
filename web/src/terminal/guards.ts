import { Terminal, type IDisposable, type ITerminalOptions } from "@xterm/xterm";
import { activateLink } from "./links.js";

/**
 * What the terminal must never do for the program in it. The clipboard addon
 * is not loaded, and the two ways an agent could still reach the clipboard
 * are closed here:
 *
 * - OSC 52 (`ESC ] 52 ; c ; <base64> BEL`) is swallowed.
 * - tmux's passthrough (`ESC P tmux ; ... ESC \`) is swallowed too, so the
 *   agent cannot tunnel an OSC 52 through it. A wrapped sequence doubles its
 *   ESC bytes, which ends the DCS and leaves a bare OSC 52 for the handler
 *   above; both layers are registered so neither is the only guard.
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
