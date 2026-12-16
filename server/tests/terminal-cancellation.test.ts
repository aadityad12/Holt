import { describe, expect, it, vi } from "vitest";
import { TerminalHub } from "../src/terminal/hub.js";
import { FakePtyFactory, FakeSink, FakeViewerHost, SESSION } from "./terminal-helpers.js";

describe("terminal open cancellation", () => {
  for (const stage of ["attach", "spawn"] as const) {
    it(`releases the viewer without joining or auditing when cancelled during ${stage}`, async () => {
      const host = new FakeViewerHost();
      host.add(SESSION, "pending_attach");
      const factory = new FakePtyFactory();
      const audit = vi.fn(() => ({ ok: true as const, id: 1 }));
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      if (stage === "attach") {
        const attach = host.attachViewer;
        host.attachViewer = async (id, viewer) => {
          started();
          await gate;
          return attach(id, viewer);
        };
      } else {
        const spawn = factory.spawn.bind(factory);
        factory.spawn = async (options) => {
          started();
          await gate;
          return spawn(options);
        };
      }
      const hub = new TerminalHub({
        factory,
        sessions: host,
        capture: async () => "",
        audit,
        ringBytes: 4096,
        maxViewers: 5,
      });
      const sink = new FakeSink();
      let cancelled = false;
      try {
        const opening = hub.open({
          sessionId: SESSION,
          sink,
          deviceLabel: "phone",
          peer: "",
          cancelled: () => cancelled,
        });
        await entered;
        cancelled = true;
        proceed();
        expect((await opening).ok).toBe(false);
        expect(hub.viewerCount(SESSION)).toBe(0);
        expect(host.attached.get(SESSION)?.size ?? 0).toBe(0);
        expect(sink.frames).toEqual([]);
        expect(audit).not.toHaveBeenCalled();
      } finally {
        hub.closeAll();
      }
    });
  }

  it("closes with retryable code 1012 when the PTY detaches while the session still runs", async () => {
    const host = new FakeViewerHost();
    host.add(SESSION, "running");
    const factory = new FakePtyFactory();
    const hub = new TerminalHub({
      factory,
      sessions: host,
      capture: async () => "",
      audit: () => ({ ok: true, id: 1 }),
      ringBytes: 4096,
      maxViewers: 5,
    });
    const sink = new FakeSink();
    try {
      const outcome = await hub.open({
        sessionId: SESSION,
        sink,
        deviceLabel: "laptop",
        peer: "",
      });
      expect(outcome.ok).toBe(true);
      factory.last.exit(0);
      expect(sink.closed).toEqual({ code: 1012, reason: "detached" });
    } finally {
      hub.closeAll();
    }
  });

  it("refuses new opens with shutdown code 1001 after closeAll()", async () => {
    const host = new FakeViewerHost();
    host.add(SESSION, "running");
    const factory = new FakePtyFactory();
    const hub = new TerminalHub({
      factory,
      sessions: host,
      capture: async () => "",
      audit: () => ({ ok: true, id: 1 }),
      ringBytes: 4096,
      maxViewers: 5,
    });
    hub.closeAll();
    const outcome = await hub.open({
      sessionId: SESSION,
      sink: new FakeSink(),
      deviceLabel: "laptop",
      peer: "",
    });
    expect(outcome).toEqual({ ok: false, code: 1001, reason: "shutdown" });
  });
});
