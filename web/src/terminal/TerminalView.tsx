import "@xterm/xterm/css/xterm.css";
import {
  clampTerminalSize,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_MAX_INPUT_BYTES,
} from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  socketUrl,
  TerminalConnection,
  terminalPath,
  type ConnectionStatus,
  type SocketLike,
  type TimerApi,
} from "./connection.js";
import { TerminalStreamSanitizer } from "./guards.js";
import { createEngine, type TerminalEngine } from "./engine.js";
import { createStickyImeBridge, type StickyImeBridge } from "./ime.js";
import {
  applyModifiers,
  EXTRA_KEYS,
  keySequence,
  NO_MODIFIERS,
  type ExtraKeyId,
  type Modifier,
  type ModifierState,
} from "./keys.js";
import { createTouchScrollBridge } from "./scroll.js";

/** Disables VT mouse reporting locally so a read-only ended screen allows plain text selection. */
const DISABLE_MOUSE_REPORTING = "\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l";

/** An agent session's terminal by its id, or another terminal socket by its path. */
type TerminalSource =
  | {
      /** `holt-` and eight hex digits. */
      sessionId: string;
      wsPath?: never;
    }
  | { sessionId?: never; wsPath: string };

export type TerminalViewProps = TerminalSource & {
  /** Told each time the connection comes up, drops to retry, or ends for good. */
  onStatus?: (status: ConnectionStatus) => void;
  /** Told once the terminal receives live output bytes. */
  onOutput?: () => void;
  /** True once the backing session is exited or ended: stops reconnecting and shows read-only state. */
  ended?: boolean;
  /** Exit code or end reason shown beside "Session ended". */
  endedDetail?: string | null;
  /** Optional footer shown beneath a read-only ended terminal (e.g. History link). */
  endedFooter?: ReactNode;
  /** Tests bring their own terminal, socket, timers and clipboard. */
  createEngine?: () => TerminalEngine;
  socketFactory?: (url: string) => SocketLike;
  timers?: TimerApi;
  copyText?: (text: string) => Promise<void>;
};

const encoder = new TextEncoder();

/** Sends `bytes` in frames the server accepts. */
function inChunks(bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += TERMINAL_MAX_INPUT_BYTES) {
    chunks.push(bytes.subarray(offset, offset + TERMINAL_MAX_INPUT_BYTES));
  }
  return chunks;
}

type ShownTerminalStatus = ConnectionStatus | "connecting" | "ended";

function statusLabel(status: ShownTerminalStatus, retryInSeconds: number | undefined): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return retryInSeconds === undefined
        ? "Reconnecting"
        : `Reconnecting (retry in ${String(retryInSeconds)}s)`;
    case "ended":
      return "Session ended";
    case "disconnected":
      return "Disconnected";
  }
}

/**
 * One viewer of a shared terminal. The server keeps one PTY per terminal; this
 * component shows it, types into it, and (when it is the controller) sets its
 * size. It talks to nothing but the terminal's socket and writes to the
 * clipboard only when the owner presses Copy selection.
 */
export function TerminalView({
  sessionId,
  wsPath,
  onStatus,
  onOutput,
  ended = false,
  endedDetail = null,
  endedFooter,
  createEngine: makeEngine = createEngine,
  socketFactory,
  timers,
  copyText = async (text) => {
    await navigator.clipboard.writeText(text);
  },
}: TerminalViewProps) {
  const screenRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<TerminalEngine | undefined>(undefined);
  const imeBridgeRef = useRef<StickyImeBridge | undefined>(undefined);
  const connectionRef = useRef<TerminalConnection | undefined>(undefined);
  const controllerRef = useRef(false);
  const modsRef = useRef<ModifierState>(NO_MODIFIERS);
  const copyRef = useRef(copyText);
  copyRef.current = copyText;
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;
  const outputRef = useRef(onOutput);
  outputRef.current = onOutput;
  const sawOutputRef = useRef(false);
  const path = wsPath ?? terminalPath(sessionId ?? "");

  const [status, setStatus] = useState<ConnectionStatus | "connecting">("connecting");
  const [retryIn, setRetryIn] = useState<number | undefined>(undefined);
  const [controller, setController] = useState(false);
  const [mods, setMods] = useState<ModifierState>(NO_MODIFIERS);
  const [note, setNote] = useState("");
  const [socketEnded, setSocketEnded] = useState(false);

  const isEnded = ended || socketEnded;
  const endedRef = useRef(isEnded);
  endedRef.current = isEnded;

  const updateMods = useCallback((next: ModifierState) => {
    modsRef.current = next;
    setMods(next);
  }, []);

  const sendInput = useCallback((data: string) => {
    if (endedRef.current) {
      return;
    }
    const bytes = encoder.encode(data);
    for (const chunk of inChunks(bytes)) {
      connectionRef.current?.sendBytes(chunk);
    }
  }, []);

  /** Makes the terminal fill its element and, as controller, tells the server. */
  const fitAndSend = useCallback(() => {
    const engine = engineRef.current;
    // A terminal on a tab that is not shown has no size of its own.
    if (endedRef.current || engine === undefined || screenRef.current?.closest("[hidden]")) {
      return;
    }
    const size = engine.proposeSize();
    if (size === undefined) {
      return;
    }
    if (size.cols !== engine.term.cols || size.rows !== engine.term.rows) {
      engine.term.resize(size.cols, size.rows);
    }
    connectionRef.current?.sendMessage({ type: "resize", cols: size.cols, rows: size.rows });
    return true;
  }, []);

  useEffect(() => {
    const screen = screenRef.current;
    if (screen === null) {
      return;
    }
    setSocketEnded(false);
    sawOutputRef.current = false;
    const engine = makeEngine();
    engineRef.current = engine;
    const { term } = engine;
    const sanitizer = new TerminalStreamSanitizer();
    term.open(screen);

    const connection = new TerminalConnection({
      url: socketUrl(path, window.location),
      ...(socketFactory === undefined ? {} : { socketFactory }),
      ...(timers === undefined ? {} : { timers }),
      onStatus: (next, detail) => {
        if (next === "disconnected" && detail?.closeCode === TERMINAL_CLOSE_SESSION_ENDED) {
          setSocketEnded(true);
        }
        setStatus(next);
        setRetryIn(next === "reconnecting" ? detail?.retryInSeconds : undefined);
        if (next !== "connected") {
          controllerRef.current = false;
          setController(false);
        }
        statusRef.current?.(next);
      },
      onBytes: (data) => {
        if (data.length > 0 && !sawOutputRef.current) {
          sawOutputRef.current = true;
          outputRef.current?.();
        }
        term.write(sanitizer.write(data));
      },
      onMessage: (message) => {
        switch (message.type) {
          case "hello": {
            sanitizer.reset();
            term.reset();
            controllerRef.current = message.controller;
            setController(message.controller);
            if (!message.controller || !fitAndSend()) {
              const size = clampTerminalSize(message.cols, message.rows);
              term.resize(size.cols, size.rows);
            }
            return;
          }
          case "controller": {
            controllerRef.current = message.controller;
            setController(message.controller);
            if (message.controller) {
              fitAndSend();
            }
            return;
          }
          case "size": {
            const size = clampTerminalSize(message.cols, message.rows);
            term.resize(size.cols, size.rows);
            return;
          }
          default:
            return;
        }
      },
    });
    connectionRef.current = connection;

    const typed = term.onData((data) => {
      if (endedRef.current) {
        return;
      }
      // Multi-char input (such as a paste) passes through applyModifiers unchanged;
      // the sticky latch is still cleared so it does not linger onto a later key.
      const next = applyModifiers(data, modsRef.current);
      if (modsRef.current.ctrl || modsRef.current.alt) {
        updateMods(NO_MODIFIERS);
      }
      sendInput(next);
    });
    const imeBridge = createStickyImeBridge({
      container: screen,
      getTextarea: () => term.textarea,
      getModifiers: () => modsRef.current,
      clearModifiers: () => {
        updateMods(NO_MODIFIERS);
      },
      sendInput,
    });
    imeBridgeRef.current = imeBridge;
    const touchScroll = createTouchScrollBridge({
      container: screen,
      getWheelTarget: () =>
        screen.querySelector<HTMLElement>(".xterm-screen") ??
        screen.querySelector<HTMLElement>(".xterm") ??
        screen,
      getMouseTrackingMode: () => term.mouseTrackingMode(),
      scrollLines: (lines) => {
        term.scrollLines(lines);
      },
    });
    const typedBinary = term.onBinary((data) => {
      if (endedRef.current) {
        return;
      }
      // A string of bytes (mouse reports): one char is one byte.
      const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff);
      for (const chunk of inChunks(bytes)) {
        connection.sendBytes(chunk);
      }
    });
    if (!endedRef.current) {
      connection.connect();
    }

    // A controller's screen size is the terminal's size.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const onResize = (): void => {
      if (!controllerRef.current || endedRef.current) {
        return;
      }
      if (pending !== undefined) {
        clearTimeout(pending);
      }
      pending = setTimeout(fitAndSend, 100);
    };
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(onResize);
    observer?.observe(screen);
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      if (pending !== undefined) {
        clearTimeout(pending);
      }
      touchScroll.dispose();
      imeBridge.dispose();
      imeBridgeRef.current = undefined;
      typed.dispose();
      typedBinary.dispose();
      connection.close();
      engine.dispose();
      connectionRef.current = undefined;
      engineRef.current = undefined;
    };
    // The engine, socket and timers are chosen once per terminal.
  }, [path]);

  // Once the backing session ends, stop reconnecting and keep the screen read-only.
  useEffect(() => {
    if (!isEnded) {
      return;
    }
    connectionRef.current?.close();
    controllerRef.current = false;
    setController(false);
    setRetryIn(undefined);
    updateMods(NO_MODIFIERS);
    const term = engineRef.current?.term;
    if (term !== undefined && term.mouseTrackingMode() !== "none") {
      term.write(DISABLE_MOUSE_REPORTING);
    }
  }, [isEnded, updateMods]);

  const pressKey = (key: ExtraKeyId): void => {
    if (endedRef.current) return;
    const applicationCursor = engineRef.current?.term.applicationCursorKeys() ?? false;
    sendInput(keySequence(key, modsRef.current, applicationCursor));
    updateMods(NO_MODIFIERS);
    engineRef.current?.term.focus();
  };

  const toggle = (modifier: Modifier): void => {
    if (endedRef.current) return;
    const enabling = !modsRef.current[modifier];
    if (enabling) {
      imeBridgeRef.current?.prepareForModifier();
    }
    updateMods({ ...modsRef.current, [modifier]: enabling });
    engineRef.current?.term.focus();
  };

  const fitToMyScreen = (): void => {
    if (endedRef.current || !connectionRef.current?.isOpen) return;
    connectionRef.current.sendMessage({ type: "claim_control" });
    controllerRef.current = true;
    setController(true);
    fitAndSend();
    engineRef.current?.term.focus();
  };

  const redraw = (): void => {
    if (endedRef.current) return;
    connectionRef.current?.sendMessage({ type: "redraw" });
    engineRef.current?.term.focus();
  };

  const copySelection = (): void => {
    const text = engineRef.current?.term.getSelection() ?? "";
    if (text === "") {
      setNote("Nothing selected");
      return;
    }
    copyRef
      .current(text)
      .then(() => {
        setNote("Copied");
      })
      .catch(() => {
        setNote("Copy failed");
      });
  };

  /** A tap on these buttons must not take the focus (and the phone keyboard) from the terminal. */
  const keepFocus = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
  };

  const shownStatus: ShownTerminalStatus = isEnded ? "ended" : status;

  return (
    <section className="terminal" aria-label="Terminal" data-ended={isEnded ? "yes" : "no"}>
      <div className="terminal-bar">
        <span
          className="terminal-status"
          role="status"
          data-status={shownStatus}
          data-controller={controller ? "yes" : "no"}
        >
          {statusLabel(shownStatus, retryIn)}
        </span>
        {isEnded ? (
          endedDetail ? (
            <span className="terminal-role">{endedDetail}</span>
          ) : null
        ) : (
          <span className="terminal-role">
            {controller ? "You set the size" : "Size set by another screen"}
          </span>
        )}
        <div className="terminal-actions">
          {isEnded ? null : (
            <>
              <button
                type="button"
                className="terminal-btn"
                disabled={status !== "connected"}
                onClick={fitToMyScreen}
              >
                Fit to my screen
              </button>
              <button
                type="button"
                className="terminal-btn"
                disabled={status !== "connected"}
                onClick={redraw}
              >
                Redraw
              </button>
            </>
          )}
          <button type="button" className="terminal-btn" onClick={copySelection}>
            Copy selection
          </button>
        </div>
        <span className="terminal-note" role="status" aria-live="polite">
          {note}
        </span>
      </div>
      <div className="terminal-screen" ref={screenRef} />
      {isEnded ? (
        endedFooter === undefined ? null : (
          <div className="terminal-ended-footer">{endedFooter}</div>
        )
      ) : (
        <div className="terminal-keys" role="toolbar" aria-label="Extra keys">
          {EXTRA_KEYS.slice(0, 3).map((key) => (
            <button
              key={key.id}
              type="button"
              className="terminal-key"
              aria-label={key.name}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => {
                pressKey(key.id);
              }}
            >
              {key.label}
            </button>
          ))}
          {(["ctrl", "alt"] as const).map((modifier) => (
            <button
              key={modifier}
              type="button"
              className="terminal-key terminal-key-sticky"
              aria-pressed={mods[modifier]}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => {
                toggle(modifier);
              }}
            >
              {modifier === "ctrl" ? "Ctrl" : "Alt"}
            </button>
          ))}
          {EXTRA_KEYS.slice(3).map((key) => (
            <button
              key={key.id}
              type="button"
              className="terminal-key"
              aria-label={key.name}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => {
                pressKey(key.id);
              }}
            >
              {key.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
