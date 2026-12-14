import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { TerminalHub, seedBytes } from "../src/terminal/hub.js";
import {
  NUDGE_RESTORE_MS,
  SharedTerminal,
  SLOW_VIEWER_BYTES,
  type LeaveReason,
  type TerminalViewer,
} from "../src/terminal/shared-terminal.js";
import { FakePtyFactory, FakeSink, FakeViewerHost, SESSION } from "./terminal-helpers.js";

function viewer(id: string, sink = new FakeSink()): TerminalViewer {
  return { id, sink, replaying: false, replayBytes: 0 };
}

async function terminalWith(ringBytes = 1024) {
  const factory = new FakePtyFactory();
  const left: [string, LeaveReason][] = [];
  const ended = vi.fn();
  const terminal = new SharedTerminal({
    name: SESSION,
    factory,
    ringBytes,
    onLeave: (v, reason) => left.push([v.id, reason]),
    onEnd: ended,
  });
  await terminal.start();
  return { terminal, factory, pty: factory.last, left, ended };
}

describe("the shared terminal", () => {
  it("replays the history and then the live bytes, in exact order", async () => {
    const { terminal, pty } = await terminalWith();
    const first = new FakeSink();
    terminal.join(viewer("a", first));
    pty.print("one ");
    pty.print("two ");
    const second = new FakeSink();
    terminal.join(viewer("b", second));
    pty.print("three");
    pty.print(" four");
    expect(second.script).toEqual(["hello", "reset", "one two ", "three", " four"]);
    expect(first.script).toEqual(["hello", "reset", "one ", "two ", "three", " four"]);
    expect(second.texts("hello")[0]).toMatchObject({
      cols: 80,
      rows: 24,
      controller: false,
      seq: 8,
      wrapped: false,
    });
    expect(first.texts("hello")[0]).toMatchObject({ controller: true, seq: 0 });
  });

  it("cuts the history in frames and keeps the bytes whole", async () => {
    const { terminal, pty } = await terminalWith(300_000);
    const big = Buffer.alloc(200_000, "x");
    pty.print(big);
    const sink = new FakeSink();
    terminal.join(viewer("a", sink));
    expect(sink.frames.filter((f) => f.kind === "bytes").length).toBeGreaterThan(3);
    expect(sink.printed.length).toBe(200_000);
  });

  it("makes the first viewer the controller and ignores a resize from anyone else", async () => {
    const { terminal, pty } = await terminalWith();
    const a = new FakeSink();
    const b = new FakeSink();
    terminal.join(viewer("a", a));
    terminal.join(viewer("b", b));
    expect(terminal.controllerId).toBe("a");
    terminal.handle("b", { type: "resize", cols: 120, rows: 40 });
    expect(pty.resizes).toEqual([]);
    terminal.handle("a", { type: "resize", cols: 120, rows: 40 });
    expect(pty.resizes).toEqual([[120, 40]]);
    expect(b.texts("size")).toEqual([{ type: "size", cols: 120, rows: 40 }]);
    expect(a.texts("size")).toEqual([]);
  });

  it("hands control over on claim_control and tells the one that lost it", async () => {
    const { terminal, pty } = await terminalWith();
    const a = new FakeSink();
    const b = new FakeSink();
    terminal.join(viewer("a", a));
    terminal.join(viewer("b", b));
    terminal.handle("b", { type: "claim_control" });
    expect(terminal.controllerId).toBe("b");
    expect(a.texts("controller")).toEqual([{ type: "controller", controller: false }]);
    expect(b.texts("controller")).toEqual([{ type: "controller", controller: true }]);
    terminal.handle("a", { type: "resize", cols: 100, rows: 30 });
    expect(pty.resizes).toEqual([]);
    terminal.handle("b", { type: "resize", cols: 100, rows: 30 });
    expect(pty.resizes).toEqual([[100, 30]]);
  });

  it("leaves nobody in control when the controller goes, until the next claim or join", async () => {
    const { terminal } = await terminalWith();
    terminal.join(viewer("a"));
    terminal.join(viewer("b"));
    terminal.leave("a", "closed");
    expect(terminal.controllerId).toBeUndefined();
    const c = new FakeSink();
    terminal.join(viewer("c", c));
    expect(c.texts("hello")[0]).toMatchObject({ controller: true });
  });

  it.each([
    [10, 2, 20, 5],
    [9999, 9999, 500, 200],
    [20, 5, 20, 5],
    [500, 200, 500, 200],
    [21, 6, 21, 6],
  ])(
    "keeps a resize of %i by %i within bounds (%i by %i)",
    async (cols, rows, wantCols, wantRows) => {
      const { terminal, pty } = await terminalWith();
      terminal.join(viewer("a"));
      terminal.handle("a", { type: "resize", cols, rows });
      const [last] = pty.resizes.slice(-1);
      if (wantCols === 80 && wantRows === 24) {
        expect(last).toBeUndefined();
      } else {
        expect(last).toEqual([wantCols, wantRows]);
      }
    },
  );

  it("drops a viewer whose socket holds more than 1 MiB, without stopping the others", async () => {
    const { terminal, pty, left } = await terminalWith();
    const slow = new FakeSink();
    const fine = new FakeSink();
    terminal.join(viewer("slow", slow));
    terminal.join(viewer("fine", fine));
    slow.buffered = SLOW_VIEWER_BYTES + 1;
    pty.print("live");
    expect(slow.closed?.code).toBe(1013);
    expect(fine.closed).toBeUndefined();
    expect(fine.printed).toBe("live");
    expect(left).toEqual([["slow", "slow"]]);
    expect(terminal.viewerCount).toBe(1);
    // It gets nothing more.
    pty.print("later");
    expect(slow.printed).toBe("live");
    expect(fine.printed).toBe("livelater");
    // Exactly 1 MiB is not too much.
    const edge = new FakeSink();
    terminal.join(viewer("edge", edge));
    edge.buffered = SLOW_VIEWER_BYTES;
    pty.print("x");
    expect(edge.closed).toBeUndefined();
  });

  it("closes a viewer that sends a frame over 16 KiB, and takes exactly 16 KiB", async () => {
    const { terminal, pty, left } = await terminalWith();
    const sink = new FakeSink();
    terminal.join(viewer("a", sink));
    terminal.handleBinary("a", Buffer.alloc(16 * 1024, "a"));
    expect(sink.closed).toBeUndefined();
    expect(pty.written).toHaveLength(1);
    terminal.handleBinary("a", Buffer.alloc(16 * 1024 + 1, "b"));
    expect(sink.closed?.code).toBe(1009);
    expect(pty.written).toHaveLength(1);
    expect(left).toEqual([["a", "too_big"]]);

    const text = new FakeSink();
    terminal.join(viewer("b", text));
    terminal.handle("b", { type: "input", data: "é".repeat(9000) });
    expect(text.closed?.code).toBe(1009);
  });

  it("writes keyboard input of any viewer to the PTY", async () => {
    const { terminal, pty } = await terminalWith();
    terminal.join(viewer("a"));
    terminal.join(viewer("b"));
    terminal.handle("b", { type: "input", data: "ls\r" });
    terminal.handleBinary("a", Buffer.from([0x03]));
    expect(pty.input).toBe("ls\r\u0003");
  });

  it("answers a ping with a pong", async () => {
    const { terminal } = await terminalWith();
    const sink = new FakeSink();
    terminal.join(viewer("a", sink));
    terminal.handle("a", { type: "ping" });
    terminal.handle("a", { type: "pong" });
    expect(sink.texts("pong")).toHaveLength(1);
  });

  describe("when the history has wrapped", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("says so in hello and makes the program redraw by a narrower size and back", async () => {
      const { terminal, pty } = await terminalWith(8);
      terminal.join(viewer("a"));
      pty.print("0123456789abcdef");
      const sink = new FakeSink();
      terminal.join(viewer("b", sink));
      expect(sink.texts("hello")[0]).toMatchObject({ wrapped: true, seq: 16 });
      expect(sink.printed).toBe("89abcdef");
      expect(pty.resizes).toEqual([[79, 24]]);
      vi.advanceTimersByTime(NUDGE_RESTORE_MS);
      expect(pty.resizes).toEqual([
        [79, 24],
        [80, 24],
      ]);
    });

    it("goes wider instead when the terminal is already at its narrowest", async () => {
      const { terminal, pty } = await terminalWith(4);
      terminal.join(viewer("a"));
      terminal.handle("a", { type: "resize", cols: 20, rows: 24 });
      pty.print("0123456789");
      terminal.join(viewer("b"));
      vi.advanceTimersByTime(NUDGE_RESTORE_MS);
      expect(pty.resizes).toEqual([
        [20, 24],
        [21, 24],
        [20, 24],
      ]);
    });

    it("does not nudge when nothing was cut off", async () => {
      const { terminal, pty } = await terminalWith(64);
      terminal.join(viewer("a"));
      pty.print("short");
      terminal.join(viewer("b"));
      vi.advanceTimersByTime(1000);
      expect(pty.resizes).toEqual([]);
    });

    it("nudges on a redraw request, but not twice at once", async () => {
      const { terminal, pty } = await terminalWith();
      terminal.join(viewer("a"));
      terminal.handle("a", { type: "redraw" });
      terminal.handle("a", { type: "redraw" });
      expect(pty.resizes).toEqual([[79, 24]]);
      vi.advanceTimersByTime(NUDGE_RESTORE_MS);
      expect(pty.resizes).toEqual([
        [79, 24],
        [80, 24],
      ]);
    });
  });

  it("closes every viewer when the PTY ends", async () => {
    const { terminal, pty, ended, left } = await terminalWith();
    const a = new FakeSink();
    terminal.join(viewer("a", a));
    pty.exit(0);
    expect(a.closed?.code).toBe(4410);
    expect(a.texts("status")).toEqual([
      { type: "status", state: "closed", reason: "session_ended" },
    ]);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(left).toEqual([["a", "session_ended"]]);
    const late = new FakeSink();
    terminal.join(viewer("late", late));
    expect(late.closed?.code).toBe(4410);
  });

  it("kills its PTY when it is disposed", async () => {
    const { terminal, pty, ended } = await terminalWith();
    const a = new FakeSink();
    terminal.join(viewer("a", a));
    terminal.dispose("shutdown");
    expect(pty.killed).toBe(true);
    expect(a.closed?.code).toBe(1001);
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

describe("seedBytes", () => {
  it("turns the pane text into terminal lines", () => {
    expect(seedBytes("a\nb\n\n")?.toString()).toBe("a\r\nb\u001b[0m\r\n");
    expect(seedBytes("\n\n")).toBeUndefined();
  });
});

interface Hub {
  hub: TerminalHub;
  factory: FakePtyFactory;
  host: FakeViewerHost;
  audit: AuditEntry[];
  capture: ReturnType<typeof vi.fn<(name: string) => Promise<string>>>;
}

function makeHub(options: { ringBytes?: number; capturedText?: string } = {}): Hub {
  const factory = new FakePtyFactory();
  const host = new FakeViewerHost();
  const audit: AuditEntry[] = [];
  const capture = vi.fn(async () => options.capturedText ?? "");
  const hub = new TerminalHub({
    factory,
    sessions: host,
    capture,
    audit: (entry) => {
      audit.push(entry);
      return { ok: true, id: audit.length };
    },
    ringBytes: options.ringBytes ?? 4096,
    maxViewers: 5,
  });
  return { hub, factory, host, audit, capture };
}

function request(sessionId = SESSION, label = "phone") {
  const sink = new FakeSink();
  return { sink, request: { sessionId, sink, deviceLabel: label, peer: "100.64.0.2" } };
}

describe("the terminal hub", () => {
  let current: Hub | undefined;
  afterEach(() => {
    current?.hub.closeAll();
    current = undefined;
  });

  it("makes one PTY per session, however many viewers, and attaches to the tmux name", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const a = request();
    const b = request();
    const opened = await Promise.all([h.hub.open(a.request), h.hub.open(b.request)]);
    expect(opened.every((o) => o.ok)).toBe(true);
    expect(h.factory.spawned).toHaveLength(1);
    expect(h.factory.spawned[0]?.options).toMatchObject({ name: SESSION, cols: 80, rows: 24 });
    h.factory.last.print("hi");
    expect(a.sink.printed).toBe("hi");
    expect(b.sink.printed).toBe("hi");
  });

  it("refuses the sixth viewer and takes another once one has left", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const opened = [];
    for (let index = 0; index < 5; index += 1) {
      const outcome = await h.hub.open(request().request);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) opened.push(outcome.viewer);
    }
    const sixth = await h.hub.open(request().request);
    expect(sixth).toEqual({ ok: false, code: 4429, reason: "too many viewers" });
    // The refused one was never attached to the session.
    expect(h.host.attachCalls).toHaveLength(5);
    expect(h.hub.viewerCount(SESSION)).toBe(5);
    opened[0]?.leave("closed");
    expect(h.hub.viewerCount(SESSION)).toBe(4);
    expect((await h.hub.open(request().request)).ok).toBe(true);
  });

  it("does not let six viewers through that arrive at the same moment", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => h.hub.open(request().request)),
    );
    expect(outcomes.filter((o) => o.ok)).toHaveLength(5);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(1);
  });

  it("refuses a session that is unknown or has ended", async () => {
    const h = (current = makeHub());
    h.host.add("holt-deadbeef", "ended");
    expect(await h.hub.open(request("holt-00000000").request)).toMatchObject({ code: 4404 });
    expect(await h.hub.open(request("not a session").request)).toMatchObject({ code: 4404 });
    expect(await h.hub.open(request("holt-deadbeef").request)).toMatchObject({ code: 4410 });
    expect(h.factory.spawned).toHaveLength(0);
    expect(h.hub.viewerCount("holt-deadbeef")).toBe(0);
  });

  it("refuses when the PTY cannot be made, and detaches the viewer", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    h.factory.failWith = new Error("no pty");
    const outcome = await h.hub.open(request().request);
    expect(outcome).toEqual({ ok: false, code: 1011, reason: "terminal unavailable" });
    expect(h.host.detachCalls).toHaveLength(1);
    expect(h.hub.viewerCount(SESSION)).toBe(0);
    // It tries again for the next viewer.
    h.factory.failWith = undefined;
    expect((await h.hub.open(request().request)).ok).toBe(true);
  });

  it("seeds the history with the captured pane when a running session has no PTY yet", async () => {
    const h = (current = makeHub({ capturedText: "line one\nline two\n\n\n" }));
    h.host.add(SESSION, "running");
    const first = request();
    await h.hub.open(first.request);
    expect(h.capture).toHaveBeenCalledWith(SESSION);
    expect(first.sink.printed).toBe("line one\r\nline two\u001b[0m\r\n");
    expect(first.sink.script.slice(0, 3)).toEqual([
      "hello",
      "reset",
      "line one\r\nline two\u001b[0m\r\n",
    ]);
    // Later output follows, and the next viewer sees both, with no second capture.
    h.factory.last.print("live");
    const second = request();
    await h.hub.open(second.request);
    expect(h.capture).toHaveBeenCalledTimes(1);
    expect(second.sink.printed).toBe("line one\r\nline two\u001b[0m\r\nlive");
  });

  it("does not capture for a session that waits for its first viewer", async () => {
    const h = (current = makeHub({ capturedText: "old" }));
    h.host.add(SESSION, "pending_attach");
    await h.hub.open(request().request);
    expect(h.capture).not.toHaveBeenCalled();
    expect(h.host.sessions.get(SESSION)).toBe("running");
  });

  it("still opens when the capture fails", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    h.capture.mockRejectedValue(new Error("tmux said no"));
    const outcome = await h.hub.open(request().request);
    expect(outcome.ok).toBe(true);
  });

  it("audits terminal.open and terminal.close, and never the bytes", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const a = request(SESSION, "my phone");
    const outcome = await h.hub.open(a.request);
    if (!outcome.ok) throw new Error("not opened");
    h.factory.last.print("password: hunter2-SECRET-BYTES\r\n");
    outcome.viewer.message({ type: "input", data: "typed-SECRET-INPUT" });
    outcome.viewer.binary(Buffer.from("binary-SECRET-INPUT"));
    outcome.viewer.leave("closed");
    expect(h.audit.map((e) => [e.action, e.result, e.target, e.actor, e.peer])).toEqual([
      ["terminal.open", "ok", SESSION, "owner:my phone", "100.64.0.2"],
      ["terminal.close", "ok", SESSION, "owner:my phone", "100.64.0.2"],
    ]);
    expect(h.audit[0]?.detail).toEqual({ session_id: SESSION, device_label: "my phone" });
    expect(h.audit[1]?.detail).toEqual({
      session_id: SESSION,
      device_label: "my phone",
      reason: "closed",
    });
    const text = JSON.stringify(h.audit);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("hunter2");
  });

  it("audits a close once, whoever ended it", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const a = request();
    const outcome = await h.hub.open(a.request);
    if (!outcome.ok) throw new Error("not opened");
    a.sink.buffered = SLOW_VIEWER_BYTES + 1;
    h.factory.last.print("x");
    outcome.viewer.leave("closed");
    const closes = h.audit.filter((e) => e.action === "terminal.close");
    expect(closes).toHaveLength(1);
    expect(closes[0]?.detail).toMatchObject({ reason: "slow" });
    expect(h.host.detachCalls).toHaveLength(1);
  });

  it("closes the viewers and forgets the terminal when the session has ended", async () => {
    const h = (current = makeHub());
    h.host.add(SESSION);
    const a = request();
    await h.hub.open(a.request);
    h.host.sessions.set(SESSION, "exited");
    h.hub.sweep();
    expect(a.sink.closed?.code).toBe(4410);
    expect(h.factory.last.killed).toBe(true);
    expect(h.hub.terminalIds()).toEqual([]);
  });

  it("makes a new PTY for a viewer after the old one ended, and captures again", async () => {
    const h = (current = makeHub({ capturedText: "screen" }));
    h.host.add(SESSION);
    await h.hub.open(request().request);
    h.factory.last.exit(1);
    expect(h.hub.terminalIds()).toEqual([]);
    const b = request();
    await h.hub.open(b.request);
    expect(h.factory.spawned).toHaveLength(2);
    expect(h.capture).toHaveBeenCalledTimes(2);
  });
});
