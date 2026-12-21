import { clampTerminalSize } from "@holt/shared";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { IDisposable, Terminal } from "@xterm/xterm";
import { createGuardedTerminal } from "./guards.js";
import { activateLink, HTTPS_LINK_REGEX } from "./links.js";

export type MouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";

/** What the view uses of xterm. Tests bring a fake of this. */
export type TerminalPort = Pick<
  Terminal,
  | "cols"
  | "rows"
  | "open"
  | "write"
  | "reset"
  | "resize"
  | "focus"
  | "getSelection"
  | "hasSelection"
  | "scrollLines"
  | "onData"
  | "onBinary"
  | "onSelectionChange"
  | "dispose"
> & {
  /** Underlying xterm helper textarea, available after `open`. */
  readonly textarea?: HTMLTextAreaElement | undefined;
  /** The program switched the cursor keys to `ESC O A` (DECCKM). */
  applicationCursorKeys(): boolean;
  /** Whether the terminal (e.g. tmux with `mouse on`) is capturing mouse events. */
  mouseTrackingMode(): MouseTrackingMode;
};

export interface TerminalEngine {
  term: TerminalPort;
  /** The size that fills the element the terminal is in, within the protocol's limits. */
  proposeSize(): { cols: number; rows: number } | undefined;
  dispose(): void;
}

/** xterm.js with the fit and link addons, and the guards of `guards.ts`. No clipboard addon. */
export function createEngine(): TerminalEngine {
  const term = createGuardedTerminal();
  const fit = new FitAddon();
  term.loadAddon(fit);
  // Only https:// addresses are underlined, and only `activateLink` opens one.
  term.loadAddon(
    new WebLinksAddon(
      (_event, uri) => {
        activateLink(uri);
      },
      { urlRegex: HTTPS_LINK_REGEX },
    ),
  );
  const port: TerminalPort = {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    get textarea() {
      return term.textarea;
    },
    open: (parent) => {
      term.open(parent);
    },
    write: (data, callback) => {
      term.write(data, callback);
    },
    reset: () => {
      term.reset();
    },
    resize: (cols, rows) => {
      term.resize(cols, rows);
    },
    focus: () => {
      term.focus();
    },
    getSelection: () => term.getSelection(),
    hasSelection: () => term.hasSelection(),
    scrollLines: (amount) => {
      term.scrollLines(amount);
    },
    onData: (listener): IDisposable => term.onData(listener),
    onBinary: (listener): IDisposable => term.onBinary(listener),
    onSelectionChange: (listener): IDisposable => term.onSelectionChange(listener),
    dispose: () => {
      term.dispose();
    },
    applicationCursorKeys: () => term.modes.applicationCursorKeysMode,
    mouseTrackingMode: () => term.modes.mouseTrackingMode,
  };
  return {
    term: port,
    proposeSize: () => {
      const size = fit.proposeDimensions();
      if (size === undefined || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) {
        return undefined;
      }
      return clampTerminalSize(size.cols, size.rows);
    },
    dispose: () => {
      term.dispose();
    },
  };
}
