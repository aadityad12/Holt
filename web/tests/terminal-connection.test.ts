import {
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SIGNED_OUT,
  type TerminalServerMessage,
} from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import {
  reconnectDelaySeconds,
  TerminalConnection,
  terminalUrl,
  type ConnectionStatus,
  type SocketLike,
  type TimerApi,
} from "../src/terminal/connection.js";

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: { code: number | undefined; reason: string | undefined } | undefined;

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sent.push(data);
    } else if (ArrayBuffer.isView(data)) {
      this.sent.push(
        new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
      );
    } else {
      this.sent.push(new Uint8Array(data));
    }
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  emitServerMessage(msg: TerminalServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  emitBytes(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    this.onmessage?.({ data: copy.buffer });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function fakeTimers(): {
  timers: TimerApi;
  scheduled: Array<{ ms: number; fn: () => void; cancelled: boolean }>;
  runNext: () => void;
} {
  let nextId = 1;
  const scheduled: Array<{ id: number; ms: number; fn: () => void; cancelled: boolean }> = [];
  return {
    scheduled,
    timers: {
      setTimeout: (fn, ms) => {
        const id = nextId++;
        scheduled.push({ id, ms, fn, cancelled: false });
        return id;
      },
      clearTimeout: (handle) => {
        const entry = scheduled.find((s) => s.id === handle);
        if (entry !== undefined) {
          entry.cancelled = true;
        }
      },
    },
    runNext: () => {
      const entry = scheduled.find((s) => !s.cancelled);
      if (entry === undefined) {
        throw new Error("no pending timer");
      }
      entry.cancelled = true;
      entry.fn();
    },
  };
}

describe("terminal connection and reconnect backoff", () => {
  it("builds ws:// or wss:// URLs for /ws/terminal/:sessionId", () => {
    expect(terminalUrl("holt-0a1b2c3d", { protocol: "https:", host: "box.ts.net" })).toBe(
      "wss://box.ts.net/ws/terminal/holt-0a1b2c3d",
    );
    expect(terminalUrl("holt-0a1b2c3d", { protocol: "http:", host: "127.0.0.1:8787" })).toBe(
      "ws://127.0.0.1:8787/ws/terminal/holt-0a1b2c3d",
    );
  });

  it("computes backoff of 1, 2, 4, 8, 10... seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(reconnectDelaySeconds)).toEqual([1, 2, 4, 8, 10, 10, 10]);
  });

  it("retries with 1, 2, 4, 8, 10s backoff on drops and resets on hello", () => {
    const sockets: FakeSocket[] = [];
    const timerRig = fakeTimers();
    const statuses: Array<{ status: ConnectionStatus; retryInSeconds: number | undefined }> = [];
    const bytesReceived: Uint8Array[] = [];
    const messages: TerminalServerMessage[] = [];

    const conn = new TerminalConnection({
      url: "wss://box.ts.net/ws/terminal/holt-0a1b2c3d",
      socketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      timers: timerRig.timers,
      onStatus: (status, detail) => {
        statuses.push({ status, retryInSeconds: detail?.retryInSeconds });
      },
      onBytes: (data) => bytesReceived.push(data),
      onMessage: (msg) => messages.push(msg),
    });

    conn.connect();
    expect(sockets).toHaveLength(1);

    // Drop 5 times in a row without hello: 1s, 2s, 4s, 8s, 10s, 10s.
    const expectedDelays = [1, 2, 4, 8, 10, 10];
    for (const [index, delay] of expectedDelays.entries()) {
      sockets[index]!.emitClose(1006);
      expect(timerRig.scheduled.at(-1)?.ms).toBe(delay * 1000);
      timerRig.runNext();
      expect(sockets).toHaveLength(index + 2);
    }

    // Server answers with hello: status becomes connected and backoff resets to 1s.
    const latest = sockets.at(-1)!;
    latest.emitServerMessage({
      type: "hello",
      cols: 80,
      rows: 24,
      controller: true,
      seq: 0,
      wrapped: false,
    });
    latest.emitBytes(new Uint8Array([0x41, 0x42]));
    expect(bytesReceived.map((b) => Buffer.from(b).toString("utf8"))).toEqual(["AB"]);
    expect(messages).toHaveLength(1);

    latest.emitClose(1001);
    expect(timerRig.scheduled.at(-1)?.ms).toBe(1000);
    expect(
      statuses.filter((s) => s.status === "reconnecting").map((s) => s.retryInSeconds),
    ).toEqual([1, 2, 4, 8, 10, 10, 1]);
    expect(statuses.some((s) => s.status === "connected")).toBe(true);
    conn.close();
  });

  it.each([TERMINAL_CLOSE_SESSION_ENDED, TERMINAL_CLOSE_SIGNED_OUT, 4404])(
    "does not reconnect after final close code %i",
    (code) => {
      const sockets: FakeSocket[] = [];
      const timerRig = fakeTimers();
      const onStatus = vi.fn();

      const conn = new TerminalConnection({
        url: "wss://box.ts.net/ws/terminal/holt-0a1b2c3d",
        socketFactory: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
        timers: timerRig.timers,
        onStatus,
        onBytes: vi.fn(),
        onMessage: vi.fn(),
      });

      conn.connect();
      sockets[0]!.emitClose(code);
      expect(onStatus).toHaveBeenCalledWith("disconnected", { attempt: 0, closeCode: code });
      expect(timerRig.scheduled).toHaveLength(0);
    },
  );
});
