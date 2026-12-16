import type { AddressInfo } from "node:net";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { revokeAllSessions } from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, listRoutes, type HoltApp } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { TerminalHub } from "../src/terminal/hub.js";
import { IDLE_TIMEOUT_MS, PING_INTERVAL_MS } from "../src/terminal/routes.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody, type FakeLocalApi } from "./fake-localapi.js";
import { createLogCapture, makeTempDir } from "./helpers.js";
import { FakePtyFactory, FakeViewerHost, SESSION } from "./terminal-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const OTHER = "100.64.0.3";

interface Client {
  ws: WebSocket;
  frames: ({ binary: true; data: Buffer } | { binary: false; json: Record<string, unknown> })[];
  closed: Promise<{ code: number; reason: string }>;
  pings: number;
  /** Resolves once `predicate` holds for the frames received so far. */
  until: (predicate: (client: Client) => boolean, timeoutMs?: number) => Promise<void>;
  /** The bytes received after the reset, as text. */
  printed: () => string;
  types: () => string[];
}

interface Rig {
  app: HoltApp;
  db: Db;
  factory: FakePtyFactory;
  host: FakeViewerHost;
  hub: TerminalHub;
  cookie: string;
  port: number;
  logs: () => string;
  rows: (action: string) => AuditRow[];
  /** Opens a WebSocket as the owner's phone. */
  connect: (options?: {
    path?: string;
    headers?: Record<string, string>;
    autoPong?: boolean;
  }) => Promise<Client>;
  /** What the server answers an upgrade with when it does not accept it. */
  refused: (path: string, headers: Record<string, string>) => Promise<number>;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

async function rig(heartbeat?: { pingMs: number; idleMs: number }): Promise<Rig> {
  const fake: FakeLocalApi = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${OTHER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
    },
  });
  const db = openDatabase(makeTempDir());
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("info", capture.stream);
  const audit = createAudit({ db, logger });
  const identity = createTailnetIdentity({ ownerLogin: OWNER_LOGIN, socketPath: fake.socketPath });
  const factory = new FakePtyFactory();
  const host = new FakeViewerHost();
  host.add(SESSION);
  const hub = new TerminalHub({
    factory,
    sessions: host,
    capture: async () => "",
    audit,
    ringBytes: 4096,
    maxViewers: 5,
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity, audit },
    terminal: { hub, ...(heartbeat === undefined ? {} : { heartbeat }) },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;
  const paired = await app.inject({
    method: "POST",
    url: "/api/pair",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": PHONE },
    payload: JSON.stringify({
      code: formatPairingCode(createPairingCode(db, audit, "admin:test", {}).code),
      device_label: "phone",
    }),
  });
  expect(paired.statusCode).toBe(200);
  const cookie = String(paired.headers["set-cookie"]).split(";")[0] ?? "";
  cleanup.push(async () => {
    await app.close();
    db.close();
    await fake.close();
  });

  const baseHeaders = (): Record<string, string> => ({
    cookie,
    origin: ORIGIN,
    "x-forwarded-for": PHONE,
  });
  const connect: Rig["connect"] = async (options = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? `/ws/terminal/${SESSION}`}`, {
      headers: { ...baseHeaders(), ...options.headers },
      autoPong: options.autoPong ?? true,
    });
    const client: Client = {
      ws,
      frames: [],
      pings: 0,
      closed: new Promise((resolve) => {
        ws.on("close", (code, reason) => {
          resolve({ code, reason: reason.toString() });
        });
      }),
      until: (predicate, timeoutMs = 2000) =>
        new Promise((resolve, reject) => {
          const started = Date.now();
          const check = (): void => {
            if (predicate(client)) {
              resolve();
            } else if (Date.now() - started > timeoutMs) {
              reject(new Error(`timed out; got ${JSON.stringify(client.types())}`));
            } else {
              setTimeout(check, 5);
            }
          };
          check();
        }),
      printed: () =>
        Buffer.concat(client.frames.flatMap((f) => (f.binary ? [f.data] : [])))
          .toString("utf8")
          .replace("\u001bc", ""),
      types: () =>
        client.frames.map((f) =>
          f.binary ? `bytes:${f.data.toString("utf8")}` : String(f.json["type"]),
        ),
    };
    ws.on("ping", () => {
      client.pings += 1;
    });
    ws.on("message", (data: Buffer, isBinary) => {
      client.frames.push(
        isBinary
          ? { binary: true, data }
          : { binary: false, json: JSON.parse(data.toString("utf8")) as Record<string, unknown> },
      );
    });
    await once(ws, "open");
    cleanup.push(() => {
      ws.terminate();
    });
    return client;
  };
  const refused: Rig["refused"] = (path, headers) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      ws.on("unexpected-response", (request, response: IncomingMessage) => {
        resolve(response.statusCode ?? 0);
        response.destroy();
        request.destroy();
      });
      ws.on("open", () => {
        ws.terminate();
        reject(new Error("the upgrade was accepted"));
      });
      ws.on("error", () => undefined);
    });
  return {
    app,
    db,
    factory,
    host,
    hub,
    cookie,
    port,
    logs: capture.text,
    rows: (action) =>
      db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[],
    connect,
    refused,
  };
}

const hello = (client: Client): boolean =>
  client.frames.some((f) => !f.binary && f.json["type"] === "hello");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("GET /ws/terminal/:sessionId: the upgrade", () => {
  it("is registered, and runs the sign-in rules before the socket is accepted", async () => {
    const r = await rig();
    expect(listRoutes(r.app).some((route) => route.url === "/ws/terminal/:sessionId")).toBe(true);
    const path = `/ws/terminal/${SESSION}`;
    const good = { cookie: r.cookie, origin: ORIGIN, "x-forwarded-for": PHONE };
    // No cookie: 401.
    expect(await r.refused(path, { origin: ORIGIN, "x-forwarded-for": PHONE })).toBe(401);
    // Wrong or missing Origin: 403.
    expect(await r.refused(path, { ...good, origin: "https://evil.example" })).toBe(403);
    expect(await r.refused(path, { cookie: r.cookie, "x-forwarded-for": PHONE })).toBe(403);
    // A device that is not the owner's: 403.
    expect(await r.refused(path, { ...good, "x-forwarded-for": OTHER })).toBe(403);
    expect(await r.refused(path, { cookie: r.cookie, origin: ORIGIN })).toBe(403);
    // A cookie that is not a session: 401.
    expect(
      await r.refused(path, { ...good, cookie: "__Host-holt_session=" + "a".repeat(43) }),
    ).toBe(401);
    // Nothing was attached or started by any of them.
    expect(r.host.attachCalls).toEqual([]);
    expect(r.factory.spawned).toEqual([]);
    const client = await r.connect();
    await client.until(hello);
    expect(r.host.attachCalls).toHaveLength(1);
  });

  it("does not log a query secret on an upgrade to a page", async () => {
    const r = await rig();
    await r.refused("/pair?token=secret", {
      cookie: r.cookie,
      origin: ORIGIN,
      "x-forwarded-for": PHONE,
    });
    expect(r.logs()).not.toContain("secret");
  });

  it("closes connected viewers with the shutdown status", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    await r.app.close();
    expect(await client.closed).toMatchObject({ code: 1001 });
    expect(
      client.frames.some(
        (f) => !f.binary && f.json["type"] === "status" && f.json["reason"] === "shutdown",
      ),
    ).toBe(true);
    expect(r.rows("terminal.close")[0]?.detail).toContain("shutdown");
  });

  it("ignores a token in the query string: no cookie stays 401, and it makes no difference with one", async () => {
    const r = await rig();
    const path = `/ws/terminal/${SESSION}?token=${"a".repeat(43)}&session=${r.cookie.split("=")[1]}`;
    expect(await r.refused(path, { origin: ORIGIN, "x-forwarded-for": PHONE })).toBe(401);
    const withToken = await r.connect({ path });
    await withToken.until(hello);
    expect(r.host.attachCalls).toHaveLength(1);
    // The token is not logged or audited.
    const everything = JSON.stringify(r.db.prepare("SELECT * FROM audit").all());
    expect(everything).not.toContain("token=");
    expect(everything).not.toContain("a".repeat(43));
  });

  it("closes a session that does not exist with a code the browser can read", async () => {
    const r = await rig();
    const client = await r.connect({ path: "/ws/terminal/holt-ffffffff" });
    expect(await client.closed).toMatchObject({ code: 4404 });
    const malformed = await r.connect({ path: "/ws/terminal/not-a-session" });
    expect(await malformed.closed).toMatchObject({ code: 4404 });
  });
});

describe("GET /ws/terminal/:sessionId: the stream", () => {
  it("sends hello, a reset and the history, then the live bytes, in that order", async () => {
    const r = await rig();
    const first = await r.connect();
    await first.until(hello);
    r.factory.last.print("earlier output\r\n");
    await first.until((c) => c.printed() === "earlier output\r\n");
    const second = await r.connect();
    r.factory.last.print("live one ");
    r.factory.last.print("live two");
    await second.until((c) => c.printed() === "earlier output\r\nlive one live two");
    expect(second.types()[0]).toBe("hello");
    expect(second.types()[1]).toBe("bytes:\u001bc");
    expect(second.types().slice(2)).toEqual([
      "bytes:earlier output\r\n",
      "bytes:live one ",
      "bytes:live two",
    ]);
    expect(second.frames[0]).toMatchObject({
      json: { type: "hello", cols: 80, rows: 24, controller: false, wrapped: false },
    });
    expect(first.frames[0]).toMatchObject({ json: { controller: true } });
    // One PTY for both.
    expect(r.factory.spawned).toHaveLength(1);
  });

  it("writes binary and JSON input to the PTY, and answers a ping", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    client.ws.send(Buffer.from([0x03]));
    client.ws.send(JSON.stringify({ type: "input", data: "ls\r" }));
    client.ws.send(JSON.stringify({ type: "ping" }));
    await client.until((c) => c.types().includes("pong"));
    expect(r.factory.last.input).toBe("\u0003ls\r");
  });

  it("lets only the controller resize, hands control over on claim_control, and bounds the size", async () => {
    const r = await rig();
    const a = await r.connect();
    await a.until(hello);
    const b = await r.connect();
    await b.until(hello);
    const pty = r.factory.last;
    b.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    a.ws.send(JSON.stringify({ type: "resize", cols: 9999, rows: 1 }));
    await b.until((c) => c.frames.some((f) => !f.binary && f.json["type"] === "size"));
    expect(pty.resizes).toEqual([[500, 5]]);
    b.ws.send(JSON.stringify({ type: "claim_control" }));
    await a.until((c) => c.frames.some((f) => !f.binary && f.json["type"] === "controller"));
    expect(a.frames.find((f) => !f.binary && f.json["type"] === "controller")).toMatchObject({
      json: { controller: false },
    });
    b.ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    a.ws.send(JSON.stringify({ type: "resize", cols: 50, rows: 20 }));
    await sleep(100);
    expect(pty.resizes).toEqual([
      [500, 5],
      [100, 30],
    ]);
    await a.until((c) =>
      c.frames.some((f) => !f.binary && f.json["type"] === "size" && f.json["cols"] === 100),
    );
  });

  it("ignores messages that are not valid, and closes a viewer that sends many", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    client.ws.send("not json");
    client.ws.send(JSON.stringify({ type: "resize", cols: "wide", rows: 3 }));
    client.ws.send(JSON.stringify({ type: "format_disk" }));
    await client.until((c) => c.types().filter((t) => t === "error").length === 3);
    expect(r.factory.last.resizes).toEqual([]);
    expect(r.factory.last.written).toEqual([]);
    for (let index = 0; index < 20; index += 1) {
      client.ws.send("{}");
    }
    expect(await client.closed).toMatchObject({ code: 1008 });
  });

  it("closes the connection of an input frame over 16 KiB", async () => {
    const r = await rig();
    const exact = await r.connect();
    await exact.until(hello);
    exact.ws.send(Buffer.alloc(16 * 1024, "a"));
    await sleep(50);
    expect(r.factory.last.written).toHaveLength(1);
    const big = await r.connect();
    await big.until(hello);
    big.ws.send(Buffer.alloc(16 * 1024 + 1, "b"));
    expect(await big.closed).toMatchObject({ code: 1009 });
    const bigText = await r.connect();
    await bigText.until(hello);
    bigText.ws.send(JSON.stringify({ type: "input", data: "c".repeat(17 * 1024) }));
    expect(await bigText.closed).toMatchObject({ code: 1009 });
    expect(r.factory.last.written).toHaveLength(1);
    // The others are not affected.
    exact.ws.send(Buffer.from("still here"));
    await sleep(50);
    expect(r.factory.last.written).toHaveLength(2);
  });

  it("refuses a sixth viewer cleanly", async () => {
    const r = await rig();
    const clients: Client[] = [];
    for (let index = 0; index < 5; index += 1) {
      const client = await r.connect();
      await client.until(hello);
      clients.push(client);
    }
    const sixth = await r.connect();
    expect(await sixth.closed).toMatchObject({ code: 4429, reason: "too many viewers" });
    expect(sixth.frames.some((f) => !f.binary && f.json["type"] === "error")).toBe(true);
    expect(hello(sixth)).toBe(false);
    expect(r.hub.viewerCount(SESSION)).toBe(5);
    // The five go on.
    r.factory.last.print("ok");
    await Promise.all(clients.map((c) => c.until((client) => client.printed() === "ok")));
    // One leaves, and the next one fits.
    clients[0]?.ws.close();
    await clients[0]?.closed;
    await sleep(20);
    const next = await r.connect();
    await next.until(hello);
  });

  it("audits terminal.open and terminal.close with the device label, and none of the bytes", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    r.factory.last.print("secret screen contents");
    client.ws.send(Buffer.from("secret keystrokes"));
    await client.until((c) => c.printed().includes("secret screen"));
    client.ws.close();
    await client.closed;
    await sleep(30);
    const open = r.rows("terminal.open");
    const close = r.rows("terminal.close");
    expect(open).toHaveLength(1);
    expect(close).toHaveLength(1);
    expect(open[0]).toMatchObject({ actor: "owner:phone", target: SESSION, result: "ok" });
    expect(JSON.parse(open[0]?.detail ?? "")).toEqual({
      session_id: SESSION,
      device_label: "phone",
    });
    expect(JSON.parse(close[0]?.detail ?? "")).toEqual({
      session_id: SESSION,
      device_label: "phone",
      reason: "closed",
    });
    const text = JSON.stringify(r.db.prepare("SELECT * FROM audit").all());
    expect(text).not.toContain("secret");
  });

  it("detaches the viewer from the session when the socket goes", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    expect(r.host.attached.get(SESSION)?.size).toBe(1);
    client.ws.terminate();
    await client.closed;
    await sleep(30);
    expect(r.host.attached.get(SESSION)?.size).toBe(0);
    expect(r.host.detachCalls).toHaveLength(1);
  });

  for (const scenario of ["disconnect during attach", "revocation during spawn"] as const) {
    it(`cancels an open on ${scenario}`, async () => {
      const r = await rig();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signal!: () => void;
      const entered = new Promise<void>((resolve) => {
        signal = resolve;
      });
      if (scenario === "disconnect during attach") {
        const attach = r.host.attachViewer;
        r.host.attachViewer = async (id, viewer) => {
          signal();
          await gate;
          return attach(id, viewer);
        };
      } else {
        const spawn = r.factory.spawn.bind(r.factory);
        r.factory.spawn = async (options) => {
          signal();
          await gate;
          return spawn(options);
        };
      }
      const client = await r.connect();
      await entered;
      if (scenario === "disconnect during attach") client.ws.terminate();
      else revokeAllSessions(r.db, Date.now());
      await client.closed;
      // The server receives the close after the client socket reports it.
      if (scenario === "disconnect during attach") await sleep(100);
      release();
      await vi.waitFor(() => expect(r.host.detachCalls).toHaveLength(1));
      expect(r.hub.viewerCount(SESSION)).toBe(0);
      expect(r.rows("terminal.open")).toHaveLength(0);
      expect(client.frames).toHaveLength(0);
    });
  }

  it("closes the terminal when the owner's session is revoked", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    revokeAllSessions(r.db, Date.now());
    const closed = await client.closed;
    expect(closed.code).toBe(4401);
    expect(r.rows("terminal.close")[0]?.detail).toContain("signed_out");
  });

  it("closes viewers with 4410 when the session's PTY ends after the session exits", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    r.host.add(SESSION, "exited");
    r.factory.last.exit(0);
    expect(await client.closed).toMatchObject({ code: 4410 });
    expect(client.frames.some((f) => !f.binary && f.json["type"] === "status")).toBe(true);
  });

  it("closes viewers with retryable 1012 when the PTY detaches while the session still runs", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello);
    r.factory.last.exit(0);
    expect(await client.closed).toMatchObject({ code: 1012, reason: "detached" });
    expect(client.frames.some((f) => !f.binary && f.json["type"] === "status")).toBe(true);
  });
});

describe("GET /ws/terminal/:sessionId: keeping the connection alive", () => {
  it("pings every 20 seconds and closes after 60 seconds of silence", () => {
    expect(PING_INTERVAL_MS).toBe(20_000);
    expect(IDLE_TIMEOUT_MS).toBe(60_000);
  });

  it("pings, and closes a viewer that stays silent", async () => {
    const r = await rig({ pingMs: 30, idleMs: 130 });
    const silent = await r.connect({ autoPong: false });
    await silent.until(hello);
    const closed = await silent.closed;
    expect(closed.code).toBe(4408);
    // 130 ms of silence with a ping every 30 ms.
    expect(silent.pings).toBeGreaterThanOrEqual(3);
    expect(silent.pings).toBeLessThanOrEqual(5);
    await sleep(20);
    expect(r.rows("terminal.close")[0]?.detail).toContain("idle");
  });

  it("keeps a viewer that answers the pings", async () => {
    const r = await rig({ pingMs: 30, idleMs: 130 });
    const alive = await r.connect({ autoPong: true });
    await alive.until(hello);
    await sleep(400);
    expect(alive.ws.readyState).toBe(WebSocket.OPEN);
    expect(alive.pings).toBeGreaterThanOrEqual(8);
  });

  it("counts any frame as a sign of life", async () => {
    const r = await rig({ pingMs: 30, idleMs: 130 });
    const typing = await r.connect({ autoPong: false });
    await typing.until(hello);
    for (let index = 0; index < 10; index += 1) {
      typing.ws.send(JSON.stringify({ type: "pong" }));
      await sleep(40);
    }
    expect(typing.ws.readyState).toBe(WebSocket.OPEN);
  });
});
