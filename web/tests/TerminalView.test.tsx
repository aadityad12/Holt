// @vitest-environment jsdom
import {
  TERMINAL_CLOSE_REFUSED,
  TERMINAL_CLOSE_SESSION_ENDED,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from "@holt/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SocketLike, TimerApi } from "../src/terminal/connection.js";
import { createEngine, type TerminalEngine, type TerminalPort } from "../src/terminal/engine.js";
import { TerminalView } from "../src/terminal/TerminalView.js";

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly clientMessages: TerminalClientMessage[] = [];
  readonly clientBytes: Uint8Array[] = [];

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    if (typeof data === "string") {
      this.clientMessages.push(JSON.parse(data) as TerminalClientMessage);
    } else if (ArrayBuffer.isView(data)) {
      this.clientBytes.push(
        new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
      );
    } else {
      this.clientBytes.push(new Uint8Array(data));
    }
  }

  close(): void {
    this.readyState = 3;
  }

  serverMessage(msg: TerminalServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  serverBytes(text: string): void {
    const bytes = new TextEncoder().encode(text);
    this.onmessage?.({ data: bytes.buffer });
  }

  serverClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  get sentInputText(): string {
    const total = this.clientBytes.reduce((sum, b) => sum + b.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.clientBytes) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(merged);
  }
}

function createFakeEngine(proposed = { cols: 110, rows: 35 }) {
  let cols = 80;
  let rows = 24;
  let selection = "";
  let appCursor = false;
  let dataListener: ((data: string) => void) | undefined;
  const written: Array<string | Uint8Array> = [];
  const resizes: Array<[number, number]> = [];
  let resets = 0;
  let focuses = 0;

  const term: TerminalPort = {
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    open: vi.fn(),
    write: vi.fn((data, cb) => {
      written.push(data);
      cb?.();
    }),
    reset: vi.fn(() => {
      resets += 1;
    }),
    resize: vi.fn((c, r) => {
      cols = c;
      rows = r;
      resizes.push([c, r]);
    }),
    focus: vi.fn(() => {
      focuses += 1;
    }),
    getSelection: () => selection,
    hasSelection: () => selection !== "",
    onData: (listener) => {
      dataListener = listener;
      return {
        dispose: () => {
          dataListener = undefined;
        },
      };
    },
    onBinary: () => ({ dispose: () => {} }),
    onSelectionChange: () => ({ dispose: () => {} }),
    dispose: vi.fn(),
    applicationCursorKeys: () => appCursor,
  };

  const engine: TerminalEngine = {
    term,
    proposeSize: () => proposed,
    dispose: vi.fn(),
  };

  return {
    engine,
    written,
    resizes,
    get resets() {
      return resets;
    },
    get focuses() {
      return focuses;
    },
    setSelection(text: string) {
      selection = text;
    },
    setApplicationCursor(on: boolean) {
      appCursor = on;
    },
    typeData(text: string) {
      dataListener?.(text);
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  const timers: TimerApi = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (handle) => {
      tasks.delete(handle as number);
    },
  };
  return {
    timers,
    delays: () => [...tasks.values()].map((t) => t.ms),
    flushNext: () => {
      const first = tasks.entries().next();
      if (first.done) throw new Error("no pending timer");
      const [id, task] = first.value;
      tasks.delete(id);
      task.fn();
    },
  };
}

describe("TerminalView", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows status chip transitions and reconnects with 1, 2, 4, 8, 10s backoff", async () => {
    const sockets: FakeSocket[] = [];
    const fakeEngine = createFakeEngine();
    const timerRig = createFakeTimers();

    const { container } = render(
      <TerminalView
        sessionId="holt-0a1b2c3d"
        createEngine={() => fakeEngine.engine}
        socketFactory={() => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        }}
        timers={timerRig.timers}
        copyText={vi.fn(async () => {})}
      />,
    );

    const statusEl = container.querySelector(".terminal-status")!;
    expect(statusEl).not.toBeNull();
    expect(statusEl.textContent).toBe("Connecting");
    expect(statusEl.getAttribute("data-status")).toBe("connecting");

    act(() => {
      sockets[0]!.serverMessage({
        type: "hello",
        cols: 80,
        rows: 24,
        controller: true,
        seq: 0,
        wrapped: false,
      });
    });

    expect(statusEl.textContent).toBe("Connected");
    expect(statusEl.getAttribute("data-status")).toBe("connected");
    expect(statusEl.getAttribute("data-controller")).toBe("yes");
    expect(screen.getByText("You set the size")).toBeTruthy();

    for (const expectedSec of [1, 2, 4, 8, 10, 10]) {
      act(() => {
        sockets.at(-1)!.serverClose(1006);
      });
      expect(statusEl.getAttribute("data-status")).toBe("reconnecting");
      expect(statusEl.textContent).toBe(`Reconnecting (retry in ${expectedSec}s)`);
      expect(timerRig.delays()).toEqual([expectedSec * 1000]);
      act(() => {
        timerRig.flushNext();
      });
    }

    // Session ended is final -> Disconnected, no retry.
    act(() => {
      sockets.at(-1)!.serverClose(TERMINAL_CLOSE_SESSION_ENDED);
    });
    expect(statusEl.getAttribute("data-status")).toBe("disconnected");
    expect(statusEl.textContent).toBe("Disconnected");
    expect(timerRig.delays()).toEqual([]);
  });

  it("takes a socket path, tells the status, and stops for good when a check refuses", () => {
    const urls: string[] = [];
    const sockets: FakeSocket[] = [];
    const statuses: string[] = [];
    const timerRig = createFakeTimers();

    render(
      <TerminalView
        wsPath="/ws/owner-shell?sessionId=holt-0a1b2c3d"
        createEngine={() => createFakeEngine().engine}
        socketFactory={(url) => {
          urls.push(url);
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        }}
        timers={timerRig.timers}
        onStatus={(status) => statuses.push(status)}
      />,
    );
    expect(urls).toEqual([`ws://${window.location.host}/ws/owner-shell?sessionId=holt-0a1b2c3d`]);

    act(() => {
      sockets[0]!.serverClose(TERMINAL_CLOSE_REFUSED, "clone_findings");
    });
    expect(statuses).toEqual(["disconnected"]);
    expect(timerRig.delays()).toEqual([]);
  });

  it("does not size the terminal from a tab that is not shown", () => {
    const sockets: FakeSocket[] = [];
    const fakeEngine = createFakeEngine({ cols: 132, rows: 42 });

    render(
      <div hidden>
        <TerminalView
          sessionId="holt-0a1b2c3d"
          createEngine={() => fakeEngine.engine}
          socketFactory={() => {
            const s = new FakeSocket();
            sockets.push(s);
            return s;
          }}
        />
      </div>,
    );
    act(() => {
      sockets[0]!.serverMessage({
        type: "hello",
        cols: 90,
        rows: 30,
        controller: true,
        seq: 0,
        wrapped: false,
      });
    });
    expect(fakeEngine.resizes).toEqual([[90, 30]]);
    expect(sockets[0]!.clientMessages).toEqual([]);
  });

  it("supports Fit to my screen, Redraw, and explicit-only Copy selection", async () => {
    const sockets: FakeSocket[] = [];
    const fakeEngine = createFakeEngine({ cols: 132, rows: 42 });
    const copyText = vi.fn(async () => {});

    render(
      <TerminalView
        sessionId="holt-0a1b2c3d"
        createEngine={() => fakeEngine.engine}
        socketFactory={() => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        }}
        copyText={copyText}
      />,
    );

    const sock = sockets[0]!;
    act(() => {
      sock.serverMessage({
        type: "hello",
        cols: 90,
        rows: 30,
        controller: false,
        seq: 12,
        wrapped: false,
      });
      sock.serverBytes("hello from pty");
    });

    expect(fakeEngine.resets).toBe(1);
    expect(fakeEngine.resizes).toContainEqual([90, 30]);
    expect(screen.getByText("Size set by another screen")).toBeTruthy();
    expect(copyText).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Fit to my screen" }));
    expect(sock.clientMessages).toEqual([
      { type: "claim_control" },
      { type: "resize", cols: 132, rows: 42 },
    ]);
    expect(screen.getByText("You set the size")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Redraw" }));
    expect(sock.clientMessages.at(-1)).toEqual({ type: "redraw" });

    // Empty selection does not call copyText.
    fireEvent.click(screen.getByRole("button", { name: "Copy selection" }));
    expect(copyText).not.toHaveBeenCalled();
    expect(screen.getByText("Nothing selected")).toBeTruthy();

    // Non-empty selection copies on explicit user click.
    fakeEngine.setSelection("selected text");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy selection" }));
    });
    expect(copyText).toHaveBeenCalledWith("selected text");
    expect(screen.getByText("Copied")).toBeTruthy();
  });

  it("sends exact VT/control sequences from the extra keys row (Esc, Ctrl-C, arrows)", () => {
    const sockets: FakeSocket[] = [];
    const fakeEngine = createFakeEngine();

    render(
      <TerminalView
        sessionId="holt-0a1b2c3d"
        createEngine={() => fakeEngine.engine}
        socketFactory={() => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        }}
        copyText={vi.fn(async () => {})}
      />,
    );

    const sock = sockets[0]!;
    act(() => {
      sock.serverMessage({
        type: "hello",
        cols: 80,
        rows: 24,
        controller: true,
        seq: 0,
        wrapped: false,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Escape" }));
    expect(sock.sentInputText).toBe("\u001b");

    // Sticky Ctrl + typed 'c' -> 0x03, then sticky Ctrl releases.
    const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });
    fireEvent.click(ctrlBtn);
    expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      fakeEngine.typeData("c");
    });
    expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
    expect(sock.sentInputText).toBe("\u001b\u0003");

    // Arrow keys in normal mode, then DECCKM mode.
    fireEvent.click(screen.getByRole("button", { name: "Arrow up" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow down" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow left" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow right" }));
    fakeEngine.setApplicationCursor(true);
    fireEvent.click(screen.getByRole("button", { name: "Arrow up" }));

    // Sticky Alt + typed 'x' -> ESC x, and navigation / symbol keys.
    const altBtn = screen.getByRole("button", { name: "Alt" });
    fireEvent.click(altBtn);
    expect(altBtn.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      fakeEngine.typeData("x");
    });
    expect(altBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Control C" }));
    fireEvent.click(screen.getByRole("button", { name: "Page up" }));
    fireEvent.click(screen.getByRole("button", { name: "Page down" }));
    fireEvent.click(screen.getByRole("button", { name: "Pipe" }));
    fireEvent.click(screen.getByRole("button", { name: "Tilde" }));
    fireEvent.click(screen.getByRole("button", { name: "Slash" }));
    fireEvent.click(screen.getByRole("button", { name: "Dash" }));

    expect(sock.sentInputText).toBe(
      "\u001b\u0003\u001b[A\u001b[B\u001b[D\u001b[C\u001bOA\u001bx\t\u0003\u001b[5~\u001b[6~|~/-",
    );
  });

  it("places the dedicated ^C key right after Esc and Tab and sends 0x03 directly", () => {
    const sockets: FakeSocket[] = [];
    const fakeEngine = createFakeEngine();

    render(
      <TerminalView
        sessionId="holt-0a1b2c3d"
        createEngine={() => fakeEngine.engine}
        socketFactory={() => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        }}
        copyText={vi.fn(async () => {})}
      />,
    );

    const sock = sockets[0]!;
    act(() => {
      sock.serverMessage({
        type: "hello",
        cols: 80,
        rows: 24,
        controller: true,
        seq: 0,
        wrapped: false,
      });
    });

    const toolbar = screen.getByRole("toolbar", { name: "Extra keys" });
    const labels = [...toolbar.querySelectorAll("button")].map((btn) => btn.textContent);
    expect(labels.slice(0, 5)).toEqual(["Esc", "Tab", "^C", "Ctrl", "Alt"]);

    const ctrlCBtn = screen.getByRole("button", { name: "Control C" });
    expect(ctrlCBtn.textContent).toBe("^C");
    fireEvent.click(ctrlCBtn);
    expect(sock.sentInputText).toBe("\u0003");
  });

  describe("Android IME composition and sticky modifiers with real xterm", () => {
    const originalMatchMedia = window.matchMedia;

    function installMatchMediaStub() {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }

    afterEach(() => {
      if (originalMatchMedia === undefined) {
        Reflect.deleteProperty(window, "matchMedia");
      } else {
        Object.defineProperty(window, "matchMedia", {
          configurable: true,
          writable: true,
          value: originalMatchMedia,
        });
      }
    });

    function renderRealTerminal() {
      installMatchMediaStub();
      const sockets: FakeSocket[] = [];
      const rendered = render(
        <TerminalView
          sessionId="holt-0a1b2c3d"
          createEngine={createEngine}
          socketFactory={() => {
            const s = new FakeSocket();
            sockets.push(s);
            return s;
          }}
          copyText={vi.fn(async () => {})}
        />,
      );
      const sock = sockets[0]!;
      act(() => {
        sock.serverMessage({
          type: "hello",
          cols: 80,
          rows: 24,
          controller: true,
          seq: 0,
          wrapped: false,
        });
      });
      const textarea = rendered.container.querySelector<HTMLTextAreaElement>(
        "textarea.xterm-helper-textarea",
      );
      expect(textarea).not.toBeNull();
      return { ...rendered, sock, textarea: textarea! };
    }

    function dispatchKey229(textarea: HTMLTextAreaElement, type: "keydown" | "keyup") {
      const event = new KeyboardEvent(type, {
        key: "Unidentified",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "keyCode", { value: 229 });
      Object.defineProperty(event, "which", { value: 229 });
      textarea.dispatchEvent(event);
    }

    function dispatchComposition(
      textarea: HTMLTextAreaElement,
      type: "compositionstart" | "compositionupdate" | "compositionend",
      data: string,
    ) {
      const event =
        typeof CompositionEvent === "function"
          ? new CompositionEvent(type, { data, bubbles: true, cancelable: true })
          : Object.assign(new Event(type, { bubbles: true, cancelable: true }), { data });
      textarea.dispatchEvent(event);
    }

    function dispatchInput(
      textarea: HTMLTextAreaElement,
      inputType: string,
      data: string,
      isComposing: boolean,
    ) {
      const event = new InputEvent("input", {
        inputType,
        data,
        isComposing,
        bubbles: true,
        composed: true,
      });
      textarea.dispatchEvent(event);
    }

    function flushZeroTimers(): Promise<void> {
      return new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }

    it("applies sticky Ctrl to an active Gboard composition without waiting for compositionend", async () => {
      const { container, sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      fireEvent.click(ctrlBtn);
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");

      // Gboard with predictive text: keydown 229 -> compositionstart -> compositionupdate("c") ->
      // insertCompositionText input -> keyup 229, with NO compositionend while suggestions stay up.
      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "c";
        dispatchComposition(textarea, "compositionupdate", "c");
        dispatchInput(textarea, "insertCompositionText", "c", true);
        dispatchKey229(textarea, "keyup");
      });

      expect(sock.sentInputText).toBe("\u0003");
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
      expect(textarea.value).toBe("");
      const compositionView = container.querySelector(".composition-view");
      expect(compositionView?.classList.contains("active")).toBe(false);

      // Even after xterm's setTimeout(0) timers and a later compositionend, no literal 'c' leaks.
      await act(async () => {
        await flushZeroTimers();
        dispatchComposition(textarea, "compositionend", "c");
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("\u0003");
    });

    it("handles repeated sticky Ctrl+c without compositionend and subsequent normal Gboard typing", async () => {
      const { sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      // First Ctrl+c (no compositionend fired by Chromium after textarea.value = "")
      fireEvent.click(ctrlBtn);
      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "c";
        dispatchComposition(textarea, "compositionupdate", "c");
        dispatchInput(textarea, "insertCompositionText", "c", true);
        dispatchKey229(textarea, "keyup");
      });

      // Second Ctrl+c (e.g. pressing Ctrl-C twice to exit)
      fireEvent.click(ctrlBtn);
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "c";
        dispatchComposition(textarea, "compositionupdate", "c");
        dispatchInput(textarea, "insertCompositionText", "c", true);
        dispatchKey229(textarea, "keyup");
      });

      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
      expect(sock.sentInputText).toBe("\u0003\u0003");

      // Normal unmodified Gboard composition afterwards still works via xterm.
      await act(async () => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "hi";
        dispatchComposition(textarea, "compositionupdate", "hi");
        dispatchInput(textarea, "insertCompositionText", "hi", true);
        dispatchComposition(textarea, "compositionend", "hi");
        dispatchKey229(textarea, "keyup");
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("\u0003\u0003hi");
    });

    it("applies sticky Alt to an active Gboard composition and clears the latch", async () => {
      const { sock, textarea } = renderRealTerminal();
      const altBtn = screen.getByRole("button", { name: "Alt" });

      fireEvent.click(altBtn);
      expect(altBtn.getAttribute("aria-pressed")).toBe("true");

      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "x";
        dispatchComposition(textarea, "compositionupdate", "x");
        dispatchInput(textarea, "insertCompositionText", "x", true);
        dispatchKey229(textarea, "keyup");
      });

      expect(sock.sentInputText).toBe("\u001bx");
      expect(altBtn.getAttribute("aria-pressed")).toBe("false");
      await act(async () => {
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("\u001bx");
    });

    it("applies sticky Ctrl to non-composition Android keyCode-229 insertText input", async () => {
      const { sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      fireEvent.click(ctrlBtn);
      act(() => {
        dispatchKey229(textarea, "keydown");
        textarea.value = "[";
        dispatchInput(textarea, "insertText", "[", false);
        dispatchKey229(textarea, "keyup");
      });

      expect(sock.sentInputText).toBe("\u001b");
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
      await act(async () => {
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("\u001b");
    });

    it("flushes an in-progress composition when latching sticky Ctrl mid-word", async () => {
      const { container, sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      // User typed "foo" on Gboard and it is still composing.
      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "foo";
        dispatchComposition(textarea, "compositionupdate", "foo");
        dispatchInput(textarea, "insertCompositionText", "foo", true);
        dispatchKey229(textarea, "keyup");
      });
      expect(sock.sentInputText).toBe("");

      // User latches Ctrl, then types 'c'.
      fireEvent.click(ctrlBtn);
      expect(sock.sentInputText).toBe("foo");
      expect(container.querySelector(".composition-view")?.classList.contains("active")).toBe(
        false,
      );

      act(() => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "c";
        dispatchComposition(textarea, "compositionupdate", "c");
        dispatchInput(textarea, "insertCompositionText", "c", true);
        dispatchKey229(textarea, "keyup");
      });

      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
      await act(async () => {
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("foo\u0003");
    });

    it("leaves multi-char pastes untouched and releases the sticky Ctrl latch", async () => {
      const { sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      // 1. Clipboard paste event with Ctrl latched.
      fireEvent.click(ctrlBtn);
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
      act(() => {
        const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEvent, "clipboardData", {
          value: { getData: () => "git status" },
        });
        textarea.dispatchEvent(pasteEvent);
      });
      expect(sock.sentInputText).toBe("git status");
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

      // 2. Multi-char IME composition (e.g. Gboard clipboard chip or swipe) with Ctrl latched.
      fireEvent.click(ctrlBtn);
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
      await act(async () => {
        dispatchKey229(textarea, "keydown");
        dispatchComposition(textarea, "compositionstart", "");
        textarea.value = "ls -la";
        dispatchComposition(textarea, "compositionupdate", "ls -la");
        dispatchInput(textarea, "insertCompositionText", "ls -la", true);
        await flushZeroTimers();
        dispatchComposition(textarea, "compositionend", "ls -la");
        dispatchKey229(textarea, "keyup");
        await flushZeroTimers();
      });
      expect(sock.sentInputText).toBe("git statusls -la");
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
    });

    it("keeps desktop keyboard input working with and without sticky Ctrl", () => {
      const { sock, textarea } = renderRealTerminal();
      const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });

      // Sticky Ctrl + desktop 'c' keydown (keyCode 67).
      fireEvent.click(ctrlBtn);
      act(() => {
        const keyEvent = new KeyboardEvent("keydown", {
          key: "c",
          code: "KeyC",
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(keyEvent, "keyCode", { value: 67 });
        Object.defineProperty(keyEvent, "which", { value: 67 });
        textarea.dispatchEvent(keyEvent);
      });
      expect(sock.sentInputText).toBe("\u0003");
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

      // Plain desktop 'a' without sticky modifiers.
      act(() => {
        const keyEvent = new KeyboardEvent("keydown", {
          key: "a",
          code: "KeyA",
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(keyEvent, "keyCode", { value: 65 });
        Object.defineProperty(keyEvent, "which", { value: 65 });
        textarea.dispatchEvent(keyEvent);
      });
      expect(sock.sentInputText).toBe("\u0003a");
    });
  });
});
