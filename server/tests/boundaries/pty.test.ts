/**
 * Boundary: the terminal (docs/threat-model.md §4, the web terminal's limits).
 * No tmux and no process: a fake PTY prints what the test says. The history is
 * exact, only one viewer sets the size, and no viewer can make Holt hold or
 * pass on more than the limits.
 */
import { once } from "node:events";
import { TERMINAL_MAX_INPUT_BYTES, TERMINAL_MAX_VIEWERS } from "@holt/shared";
import { describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import { TerminalHub, type OpenViewer } from "../../src/terminal/hub.js";
import { TerminalRing } from "../../src/terminal/ring.js";
import { SLOW_VIEWER_BYTES } from "../../src/terminal/shared-terminal.js";
import { FakePtyFactory, FakeSink, FakeViewerHost, SESSION } from "../terminal-helpers.js";
import { ORIGIN, PHONE, startFullApp } from "./full-app.js";
import { PROVIDER } from "./providers.js";

function rig(ringBytes = 1024) {
  const factory = new FakePtyFactory();
  const host = new FakeViewerHost();
  host.add(SESSION);
  const hub = new TerminalHub({
    factory,
    sessions: host,
    capture: async () => "",
    audit: () => ({ ok: true }) as never,
    ringBytes,
    maxViewers: TERMINAL_MAX_VIEWERS,
  });
  const open = async (): Promise<{ sink: FakeSink; viewer: OpenViewer }> => {
    const sink = new FakeSink();
    const outcome = await hub.open({
      sessionId: SESSION,
      sink,
      deviceLabel: "phone",
      peer: PHONE,
    });
    if (!outcome.ok) {
      throw new Error(`refused ${outcome.code} ${outcome.reason}`);
    }
    return { sink, viewer: outcome.viewer };
  };
  return { factory, host, hub, open };
}

describe("the history ring", () => {
  it("keeps exactly the last N bytes through any number of wraps", () => {
    for (const capacity of [1, 7, 64]) {
      const ring = new TerminalRing(capacity);
      let all = Buffer.alloc(0);
      for (let step = 0; step < 200; step += 1) {
        // Sizes below, at and above the capacity.
        const size = (step * 13) % (capacity * 2 + 1);
        const bytes = Buffer.from(Array.from({ length: size }, (_, i) => (step + i) % 251));
        ring.append(bytes);
        all = Buffer.concat([all, bytes]);
        expect(ring.snapshot().equals(all.subarray(Math.max(0, all.length - capacity)))).toBe(true);
        expect(ring.seq).toBe(all.length);
        expect(ring.wrapped).toBe(all.length > capacity);
      }
      ring.wrapped = false;
    }
  });
});

describe("a viewer that joins", () => {
  it("gets the history first, then the live bytes, with no gap and nothing twice", async () => {
    const { factory, open } = rig();
    const first = await open();
    factory.last.print("one ");
    factory.last.print("two ");
    const late = await open();
    factory.last.print("three");
    expect(late.sink.script).toEqual(["hello", "reset", "one two ", "three"]);
    expect(late.sink.texts("hello")[0]).toMatchObject({ seq: 8, controller: false });
    expect(first.sink.printed).toBe("one two three");
    expect(factory.spawned).toHaveLength(1);
  });
});

describe("the terminal size", () => {
  it("is set by the controller alone, and control changes hands only by asking", async () => {
    const { factory, open } = rig();
    const first = await open();
    const second = await open();
    const pty = factory.last;

    second.viewer.message({ type: "resize", cols: 100, rows: 30 });
    expect(pty.resizes).toEqual([]);
    first.viewer.message({ type: "resize", cols: 100, rows: 30 });
    expect(pty.resizes).toEqual([[100, 30]]);
    expect(second.sink.texts("size")).toEqual([{ type: "size", cols: 100, rows: 30 }]);

    second.viewer.message({ type: "claim_control" });
    expect(first.sink.texts("controller")).toEqual([{ type: "controller", controller: false }]);
    expect(second.sink.texts("controller")).toEqual([{ type: "controller", controller: true }]);
    first.viewer.message({ type: "resize", cols: 90, rows: 20 });
    expect(pty.resizes).toHaveLength(1);
    second.viewer.message({ type: "resize", cols: 9000, rows: 1 });
    expect(pty.resizes.at(-1)).toEqual([500, 5]);

    // The controller leaves: nobody takes over by themselves.
    second.viewer.leave("closed");
    first.viewer.message({ type: "resize", cols: 90, rows: 20 });
    expect(pty.resizes).toHaveLength(2);
  });
});

describe("the limits", () => {
  it("drops a viewer that falls 1 MiB behind with 1013, and keeps the others", async () => {
    const { factory, hub, open } = rig();
    const slow = await open();
    const fine = await open();
    slow.sink.buffered = SLOW_VIEWER_BYTES;
    factory.last.print("still room");
    expect(slow.sink.closed).toBeUndefined();
    slow.sink.buffered = SLOW_VIEWER_BYTES + 1;
    factory.last.print(" and on");
    expect(slow.sink.closed?.code).toBe(1013);
    expect(fine.sink.closed).toBeUndefined();
    expect(fine.sink.printed).toBe("still room and on");
    expect(hub.viewerCount(SESSION)).toBe(1);
  });

  it("closes a viewer that sends more than 16 KiB at once with 1009", async () => {
    const { factory, open } = rig();
    const most = "x".repeat(TERMINAL_MAX_INPUT_BYTES);
    for (const send of [
      (viewer: OpenViewer) => viewer.binary(Buffer.from(`${most}y`)),
      (viewer: OpenViewer) => viewer.message({ type: "input", data: `${most}y` }),
    ]) {
      const { sink, viewer } = await open();
      viewer.binary(Buffer.from(most));
      expect(sink.closed).toBeUndefined();
      send(viewer);
      expect(sink.closed?.code).toBe(1009);
    }
    expect(factory.spawned.flatMap(({ pty }) => pty.input).join("")).toBe(most + most);
  });

  it("takes five viewers and refuses the sixth", async () => {
    const { hub, open } = rig();
    const viewers = [];
    for (let i = 0; i < TERMINAL_MAX_VIEWERS; i += 1) {
      viewers.push(await open());
    }
    expect(TERMINAL_MAX_VIEWERS).toBe(5);
    await expect(open()).rejects.toThrow("refused 4429");
    viewers[0]!.viewer.leave("closed");
    await expect(open()).resolves.toBeDefined();
    expect(hub.viewerCount(SESSION)).toBe(5);
  });
});

describe("over the real WebSocket", () => {
  it("holds the input limit, the viewer limit and the replay order", async () => {
    const app = await startFullApp({
      items: { o__r__1: { key: "o/r#1", slug: "o__r__1", status: "ready" } },
    });
    const { cookie } = await app.pair();
    const started = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key: "o/r#1", provider: PROVIDER }),
      },
      cookie,
    );
    expect(started.statusCode, started.body).toBe(201);
    const { id } = started.json<{ session: { id: string } }>().session;

    const connect = async () => {
      const ws = new WebSocket(`ws+unix:${app.webSocket}:/ws/terminal/${id}`, {
        headers: { origin: ORIGIN, "x-forwarded-for": PHONE, cookie },
      });
      let output = "";
      let closeCode: number | undefined;
      ws.on("message", (data: RawData, binary) => {
        if (binary) output += (data as Buffer).toString("utf8");
      });
      const closed = new Promise<number>((resolve) => {
        ws.on("close", (code) => {
          closeCode = code;
          resolve(code);
        });
      });
      await once(ws, "open");
      const until = async (text: string) => {
        const deadline = Date.now() + 5000;
        while (!output.includes(text)) {
          if (Date.now() > deadline || closeCode !== undefined) {
            throw new Error(`no ${text} in ${JSON.stringify(output)} (closed ${closeCode})`);
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return output;
      };
      return { ws, closed, until };
    };

    const first = await connect();
    await first.until("\u001bc");
    app.terminalPty.last.print("before ");
    await first.until("before ");
    const second = await connect();
    await second.until("before ");
    app.terminalPty.last.print("after");
    expect(await second.until("after")).toBe("\u001bcbefore after");

    const others = [await connect(), await connect(), await connect()];
    const sixth = await connect();
    expect(await sixth.closed).toBe(4429);

    first.ws.send(Buffer.alloc(TERMINAL_MAX_INPUT_BYTES + 1, 0x61));
    expect(await first.closed).toBe(1009);
    expect(app.terminalPty.last.input).toBe("");
    for (const client of [second, ...others]) {
      client.ws.close();
      await client.closed;
    }
  });
});
