import { describe, expect, it } from "vitest";
import { TerminalHub } from "../src/terminal/hub.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";
import { FakePtyFactory, FakeSink } from "./terminal-helpers.js";

function hubOn(s: SessionSetup, factory = new FakePtyFactory()) {
  const hub = new TerminalHub({
    factory,
    sessions: s.manager,
    capture: (name) => s.runner.capture(name),
    audit: (entry) => ({ ok: true, id: entry.action.length }),
    ringBytes: 4096,
    maxViewers: 5,
  });
  return { hub, factory };
}

function open(hub: TerminalHub, id: string) {
  const sink = new FakeSink();
  return hub.open({ sessionId: id, sink, deviceLabel: "phone", peer: "100.64.0.2" });
}

describe("the terminal and the session manager (#14)", () => {
  it("starts a pending_attach pair session when its first viewer connects", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      expect(session.status).toBe("pending_attach");
      const { hub, factory } = hubOn(s);
      try {
        const outcome = await open(hub, session.id);
        expect(outcome.ok).toBe(true);
        expect(s.runner.start).toHaveBeenCalledTimes(1);
        expect(s.manager.get(session.id)).toMatchObject({
          status: "running",
          viewers: 1,
          unattended_since: null,
        });
        // A fresh session has no history in tmux to capture.
        expect(s.runner.capture).not.toHaveBeenCalled();
        expect(factory.spawned[0]?.options.name).toBe(session.id);
      } finally {
        hub.closeAll();
      }
    });
  });

  it("marks a pair or own session unattended when its last viewer disconnects", async () => {
    for (const mode of ["pair", "own"] as const) {
      await withSessions(async (s) => {
        s.addItem(KEY, { mode });
        const session = await s.startSession();
        const { hub } = hubOn(s);
        try {
          const first = await open(hub, session.id);
          const second = await open(hub, session.id);
          if (!first.ok || !second.ok) throw new Error("not opened");
          expect(s.manager.get(session.id)?.viewers).toBe(2);
          first.viewer.leave("closed");
          expect(s.unattended).toHaveLength(0);
          expect(s.manager.get(session.id)).toMatchObject({ viewers: 1, unattended_since: null });
          second.viewer.leave("closed");
          expect(s.unattended.map((u) => u.id)).toEqual([session.id]);
          expect(s.manager.get(session.id)).toMatchObject({
            viewers: 0,
            unattended_since: "2026-12-01T00:00:00.000Z",
          });
          // Watching again clears it.
          const again = await open(hub, session.id);
          expect(again.ok).toBe(true);
          expect(s.manager.get(session.id)?.unattended_since).toBeNull();
        } finally {
          hub.closeAll();
        }
      });
    }
  });

  it("detaches the viewers when the terminal is shut down", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      const { hub } = hubOn(s);
      const outcome = await open(hub, session.id);
      expect(outcome.ok).toBe(true);
      hub.closeAll();
      expect(s.manager.get(session.id)).toMatchObject({ viewers: 0 });
      expect(s.unattended).toHaveLength(1);
    });
  });

  it("seeds the history from agentctl capture for a session found running after a restart", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await s.startSession();
      // The first viewer starts the agent; then Holt restarts.
      const before = hubOn(s);
      const opened = await open(before.hub, session.id);
      if (!opened.ok) throw new Error("not opened");
      opened.viewer.leave("closed");
      before.hub.closeAll();

      s.runner.capture.mockResolvedValue("history line 1\nhistory line 2\n");
      const restarted = s.restart();
      await restarted.recover();
      const after = hubOn({ ...s, manager: restarted });
      try {
        const sink = new FakeSink();
        const outcome = await after.hub.open({
          sessionId: session.id,
          sink,
          deviceLabel: "phone",
          peer: "",
        });
        expect(outcome.ok).toBe(true);
        expect(s.runner.capture).toHaveBeenCalledWith(session.id);
        expect(sink.printed).toBe("history line 1\r\nhistory line 2\u001b[0m\r\n");
        expect(sink.script[0]).toBe("hello");
        expect(sink.script[1]).toBe("reset");
      } finally {
        after.hub.closeAll();
      }
    });
  });
});
