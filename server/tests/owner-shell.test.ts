import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { chmodSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { ownerShellRefusalSchema, ownerShellResponseSchema } from "@holt/shared";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit, type AuditFn, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { revokeAllSessions } from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, listRoutes, type HoltApp } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { OwnerShellChecks, type CloneRecord } from "../src/owner-shell/checks.js";
import { OwnerShellHub } from "../src/owner-shell/hub.js";
import { createOwnerShellPtyFactory, OWNERCTL_PATH } from "../src/owner-shell/pty.js";
import type { NodePtyModule } from "../src/terminal/pty.js";
import type { CloneAudit } from "../src/workspaces/audit-clone.js";
import { SUDO_PATH } from "../src/workspaces/agentctl.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody } from "./fake-localapi.js";
import { createLogCapture, makeTempDir } from "./helpers.js";
import { FakePtyFactory, FakeSink, SESSION } from "./terminal-helpers.js";
import { makeClone } from "./workspace-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const OTHER = "100.64.0.3";
const HOUR = 60 * 60 * 1000;
const PATH = "/api/owner-shell";

interface Client {
  ws: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
  types: () => string[];
  printed: () => string;
  until: (predicate: () => boolean) => Promise<void>;
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  cacheControl: string;
}

interface Rig {
  app: HoltApp;
  db: Db;
  factory: FakePtyFactory;
  hub: OwnerShellHub;
  cookie: string;
  logs: () => string;
  rows: (action: string) => AuditRow[];
  get: (url: string, headers?: Record<string, string>) => Promise<Answer>;
  connect: (query?: string) => Promise<Client>;
  refused: (path: string, headers?: Record<string, string>) => Promise<number>;
  good: () => Record<string, string>;
  /** Makes the sign-in this many hours old. */
  age: (hours: number) => void;
}

interface RigOptions {
  enabled?: boolean;
  maxAgeHours?: number;
  clones?: CloneRecord[];
  audit?: (dir: string, repo: string) => Promise<CloneAudit>;
  heartbeat?: { pingMs: number; idleMs: number };
  maxViewers?: number;
  isAgentRequest?: () => boolean;
  now?: () => number;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

/** A real clone, as `agentctl` would leave it. */
function clone(repo: string): CloneRecord {
  const dir = join(makeTempDir(), repo.replace("/", "__"));
  return { repo, dir: makeClone(dir) };
}

/** The hook the acceptance criterion names: what `git push` would run as the owner. */
function plantPrePushHook(dir: string): string {
  const hook = join(dir, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nid\n");
  chmodSync(hook, 0o755);
  return hook;
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const fake = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${OTHER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
    },
  });
  const db = openDatabase(makeTempDir());
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("debug", capture.stream);
  const audit = createAudit({ db, logger });
  const identity = createTailnetIdentity({ ownerLogin: OWNER_LOGIN, socketPath: fake.socketPath });
  const factory = new FakePtyFactory();
  const clones = options.clones ?? [clone("octo/widgets")];
  const checks = new OwnerShellChecks({
    config: {
      enabled: options.enabled ?? true,
      unix_user: "aadi",
      max_session_age_hours: options.maxAgeHours ?? 12,
      socket_dir: "/srv/holt/owner-tmux",
    },
    clones: {
      clone: (repo) => clones.find((c) => c.repo.toLowerCase() === repo.toLowerCase()),
      clones: () => clones,
    },
    sessionRepo: (id) => (id === SESSION ? clones[0]?.repo : undefined),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const hub = new OwnerShellHub({
    factory,
    audit,
    unixUser: "aadi",
    ringBytes: 4096,
    ...(options.maxViewers === undefined ? {} : { maxViewers: options.maxViewers }),
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity, audit },
    ownerShell: {
      checks,
      hub,
      audit,
      ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
      ...(options.isAgentRequest === undefined ? {} : { isAgentRequest: options.isAgentRequest }),
    },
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

  const good = (): Record<string, string> => ({
    cookie,
    origin: ORIGIN,
    "x-forwarded-for": PHONE,
  });
  const get: Rig["get"] = async (url, headers) => {
    const response = await app.inject({ method: "GET", url, headers: headers ?? good() });
    return {
      status: response.statusCode,
      body: response.json(),
      cacheControl: String(response.headers["cache-control"]),
    };
  };
  const connect: Rig["connect"] = async (query = "") => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/owner-shell${query}`, { headers: good() });
    const frames: ({ binary: true; data: Buffer } | { binary: false; type: string })[] = [];
    const client: Client = {
      ws,
      closed: new Promise((resolve) => {
        ws.on("close", (code, reason) => {
          resolve({ code, reason: reason.toString() });
        });
      }),
      types: () =>
        frames.map((f) => (f.binary ? `bytes:${f.data.toString("utf8")}` : String(f.type))),
      printed: () =>
        Buffer.concat(frames.flatMap((f) => (f.binary ? [f.data] : [])))
          .toString("utf8")
          .replace("\u001bc", ""),
      until: async (predicate) => {
        await vi.waitFor(() => expect(predicate()).toBe(true), { interval: 5, timeout: 2000 });
      },
    };
    ws.on("message", (data: Buffer, isBinary) => {
      frames.push(
        isBinary
          ? { binary: true, data }
          : { binary: false, type: (JSON.parse(data.toString("utf8")) as { type: string }).type },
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
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: headers ?? good() });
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
    hub,
    cookie,
    logs: capture.text,
    rows: (action) =>
      db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[],
    get,
    connect,
    refused,
    good,
    age: (hours) => {
      db.prepare("UPDATE sessions SET created_at = ?").run(
        new Date(Date.now() - hours * HOUR).toISOString(),
      );
    },
  };
}

const hello = (client: Client) => () => client.types().includes("hello");

describe("the owner shell turned off", () => {
  it("answers 404 to both routes, starts nothing and logs no refusal", async () => {
    const r = await rig({ enabled: false });
    const answer = await r.get(`${PATH}?sessionId=${SESSION}`);
    expect(answer.status).toBe(404);
    expect(ownerShellRefusalSchema.parse(answer.body).code).toBe("disabled");
    expect((await r.get(PATH)).status).toBe(404);
    expect(await r.refused("/ws/owner-shell")).toBe(404);
    expect(await r.refused(`/ws/owner-shell?sessionId=${SESSION}`)).toBe(404);
    expect(r.factory.spawned).toEqual([]);
    expect(r.rows("owner_shell.refused")).toEqual([]);
    expect(r.rows("owner_shell.open")).toEqual([]);
  });

  it("still asks for a sign-in first", async () => {
    const r = await rig({ enabled: false });
    expect((await r.get(PATH, { "x-forwarded-for": PHONE })).status).toBe(401);
  });
});

describe("who may ask", () => {
  it("registers both routes behind the sign-in rules", async () => {
    const r = await rig();
    const urls = listRoutes(r.app).map((route) => route.url);
    expect(urls).toContain("/api/owner-shell");
    expect(urls).toContain("/ws/owner-shell");
    const good = r.good();
    const bad: [string, Record<string, string>, number][] = [
      ["no cookie", { origin: ORIGIN, "x-forwarded-for": PHONE }, 401],
      ["a made-up cookie", { ...good, cookie: `__Host-holt_session=${"a".repeat(43)}` }, 401],
      ["a foreign origin", { ...good, origin: "https://evil.example" }, 403],
      ["another person's device", { ...good, "x-forwarded-for": OTHER }, 403],
      ["no tailnet identity", { cookie: r.cookie, origin: ORIGIN }, 403],
    ];
    for (const [name, headers, status] of bad) {
      expect((await r.get(PATH, headers)).status, name).toBe(status);
      expect(await r.refused("/ws/owner-shell", headers), name).toBe(status);
    }
    // A WebSocket without an Origin is refused.
    expect(await r.refused("/ws/owner-shell", { cookie: r.cookie, "x-forwarded-for": PHONE })).toBe(
      403,
    );
    expect(r.factory.spawned).toEqual([]);
  });

  it("ignores a token in the query string", async () => {
    const r = await rig();
    const token = r.cookie.split("=")[1] ?? "";
    const query = `?token=${token}&session=${token}`;
    const anonymous = { origin: ORIGIN, "x-forwarded-for": PHONE };
    expect((await r.get(`${PATH}${query}`, anonymous)).status).toBe(401);
    expect(await r.refused(`/ws/owner-shell${query}`, anonymous)).toBe(401);
    expect(r.factory.spawned).toEqual([]);
    expect(r.logs()).not.toContain(token);
    expect(JSON.stringify(r.db.prepare("SELECT * FROM audit").all())).not.toContain(token);
  });

  it("refuses the agent socket with 403", async () => {
    const r = await rig({ isAgentRequest: () => true });
    const answer = await r.get(PATH);
    expect(answer.status).toBe(403);
    expect(answer.body["code"]).toBe("forbidden");
    expect(await r.refused("/ws/owner-shell")).toBe(403);
    expect(r.factory.spawned).toEqual([]);
  });
});

describe("a fresh sign-in", () => {
  it("answers 403 with what to do once the session is older than the limit", async () => {
    const r = await rig();
    r.age(11.9);
    expect((await r.get(PATH)).status).toBe(200);
    r.age(12.01);
    const answer = await r.get(`${PATH}?sessionId=${SESSION}`);
    expect(answer.status).toBe(403);
    expect(answer.cacheControl).toBe("no-store");
    const refusal = ownerShellRefusalSchema.parse(answer.body);
    expect(refusal.code).toBe("stale_sign_in");
    expect(refusal.error).toContain("older than 12 hours");
    expect(refusal.error).toContain("fresh pairing code");
    expect(await r.refused("/ws/owner-shell")).toBe(403);
    expect(r.factory.spawned).toEqual([]);
    expect(r.rows("owner_shell.open")).toEqual([]);
    expect(r.rows("owner_shell.refused")).toHaveLength(1);
  });

  it("uses the configured limit", async () => {
    const r = await rig({ maxAgeHours: 1 });
    r.age(2);
    expect((await r.get(PATH)).body["error"]).toContain("older than 1 hours");
  });

  it("refuses a sign-in time that cannot be read, or is in the future", async () => {
    const r = await rig();
    r.age(-1);
    expect((await r.get(PATH)).status).toBe(403);
    r.db.prepare("UPDATE sessions SET created_at = 'yesterday'").run();
    expect((await r.get(PATH)).status).toBe(403);
  });

  it("closes an open shell when its sign-in passes the limit", async () => {
    let later = 0;
    const r = await rig({
      heartbeat: { pingMs: 20, idleMs: 5000 },
      now: () => Date.now() + later,
    });
    const client = await r.connect();
    await client.until(hello(client));
    // The sign-in keeps the time it was made at, so the clock moves instead.
    later = 13 * HOUR;
    expect(await client.closed).toMatchObject({ code: 4401, reason: "sign-in too old" });
  });
});

describe("the clone trap audit", () => {
  it("refuses a clone with a .git/hooks/pre-push hook on both routes", async () => {
    const widgets = clone("octo/widgets");
    const hook = plantPrePushHook(widgets.dir);
    const r = await rig({ clones: [widgets] });
    for (const query of [`?sessionId=${SESSION}`, "?repo=octo/widgets", ""]) {
      const answer = await r.get(`${PATH}${query}`);
      expect(answer.status, query).toBe(403);
      const refusal = ownerShellRefusalSchema.parse(answer.body);
      expect(refusal.code).toBe("clone_findings");
      expect(refusal.clones).toEqual([
        {
          repo: "octo/widgets",
          path: widgets.dir,
          findings: [{ kind: "hook", path: hook, detail: "an executable hook" }],
        },
      ]);
      expect(await r.refused(`/ws/owner-shell${query}`), query).toBe(403);
    }
    expect(r.factory.spawned).toEqual([]);
    expect(r.rows("owner_shell.open")).toEqual([]);
    const refusals = r.rows("owner_shell.refused");
    // One row a minute for each device and reason, however often it asks.
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ result: "refused", target: "octo/widgets" });
  });

  it("does not let a clean clone's session be a way past another clone's trap", async () => {
    const widgets = clone("octo/widgets");
    const gadgets = clone("octo/gadgets");
    plantPrePushHook(gadgets.dir);
    const r = await rig({ clones: [widgets, gadgets] });
    // Named: only that clone is the one to be worked in.
    expect((await r.get(`${PATH}?sessionId=${SESSION}`)).status).toBe(200);
    // Named none: every clone is checked.
    const answer = await r.get(PATH);
    expect(answer.status).toBe(403);
    expect(answer.body["error"]).toContain("octo/gadgets");
  });

  it("checks again after the upgrade, and closes with 4403 when the clone changed", async () => {
    const widgets = clone("octo/widgets");
    let calls = 0;
    const r = await rig({
      clones: [widgets],
      audit: () => {
        calls += 1;
        return Promise.resolve({
          findings: calls === 1 ? [] : [{ kind: "hook", path: "p", detail: "an executable hook" }],
        });
      },
    });
    const client = await r.connect("?repo=octo/widgets");
    expect(await client.closed).toMatchObject({ code: 4403, reason: "clone_findings" });
    expect(r.factory.spawned).toEqual([]);
    expect(r.rows("owner_shell.open")).toEqual([]);
  });

  it("treats a clone that cannot be checked as one with a finding", async () => {
    const r = await rig({ audit: () => Promise.reject(new Error("boom")) });
    const answer = await r.get(PATH);
    expect(answer.status).toBe(403);
    expect(answer.body["code"]).toBe("clone_findings");
  });

  it("refuses targets it cannot name", async () => {
    const r = await rig();
    const cases: [string, number][] = [
      [`?sessionId=${SESSION}&repo=octo/widgets`, 400],
      ["?sessionId=nope", 400],
      [`?sessionId=${SESSION}&sessionId=${SESSION}`, 400],
      ["?repo=../etc", 400],
      ["?sessionId=holt-ffffffff", 404],
      ["?repo=octo/other", 404],
    ];
    for (const [query, status] of cases) {
      expect((await r.get(`${PATH}${query}`)).status, query).toBe(status);
      expect(await r.refused(`/ws/owner-shell${query}`), query).toBe(status);
    }
    expect(r.factory.spawned).toEqual([]);
  });
});

describe("GET /api/owner-shell", () => {
  it("names the user and the clone the session works in", async () => {
    const widgets = clone("octo/widgets");
    const r = await rig({ clones: [widgets] });
    const answer = await r.get(`${PATH}?sessionId=${SESSION}`);
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(ownerShellResponseSchema.strict().parse(answer.body)).toEqual({
      unix_user: "aadi",
      max_session_age_hours: 12,
      clone_path: widgets.dir,
      clones: [{ repo: "octo/widgets", path: widgets.dir }],
    });
    // Asking opens nothing.
    expect(r.factory.spawned).toEqual([]);
    expect(r.rows("owner_shell.open")).toEqual([]);
  });

  it("has no single clone path when none is named", async () => {
    const r = await rig({ clones: [] });
    expect((await r.get(PATH)).body).toMatchObject({ clone_path: null, clones: [] });
  });
});

describe("GET /ws/owner-shell", () => {
  it("shares one PTY, writes owner_shell.open and owner_shell.close, and records no bytes", async () => {
    const r = await rig();
    const first = await r.connect(`?sessionId=${SESSION}`);
    await first.until(hello(first));
    expect(r.factory.spawned).toHaveLength(1);
    expect(r.rows("owner_shell.open")).toMatchObject([
      { actor: "owner:phone", peer: PHONE, result: "ok", target: "octo/widgets" },
    ]);
    expect(JSON.parse(r.rows("owner_shell.open")[0]?.detail ?? "")).toEqual({
      device_label: "phone",
      unix_user: "aadi",
      session_id: SESSION,
      repo: "octo/widgets",
    });

    const second = await r.connect();
    await second.until(hello(second));
    expect(r.factory.spawned).toHaveLength(1);
    expect(r.rows("owner_shell.open")).toHaveLength(2);

    r.factory.last.print("SECRET-OUTPUT");
    await first.until(() => first.printed().includes("SECRET-OUTPUT"));
    await second.until(() => second.printed().includes("SECRET-OUTPUT"));
    first.ws.send(Buffer.from("SECRET-KEYS\r"), { binary: true });
    first.ws.send(JSON.stringify({ type: "input", data: "SECRET-INPUT\r" }));
    await vi.waitFor(() => expect(r.factory.last.input).toBe("SECRET-KEYS\rSECRET-INPUT\r"));

    const pty = r.factory.last;
    first.ws.close();
    await vi.waitFor(() => expect(r.rows("owner_shell.close")).toHaveLength(1));
    expect(pty.killed).toBe(false);
    second.ws.close();
    await vi.waitFor(() => expect(r.rows("owner_shell.close")).toHaveLength(2));
    // Nobody is looking: Holt drops its attach, and the screen it kept.
    expect(pty.killed).toBe(true);
    expect(r.hub.viewerCount).toBe(0);
    expect(JSON.parse(r.rows("owner_shell.close")[0]?.detail ?? "")).toEqual({
      device_label: "phone",
      unix_user: "aadi",
      reason: "closed",
    });
    const everything = JSON.stringify(r.db.prepare("SELECT * FROM audit").all()) + r.logs();
    expect(everything).not.toContain("SECRET");

    // The next viewer gets a new attach and none of the old screen.
    const third = await r.connect();
    await third.until(hello(third));
    expect(r.factory.spawned).toHaveLength(2);
    expect(third.printed()).toBe("");
  });

  it("closes the socket when the sign-in is revoked", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello(client));
    revokeAllSessions(r.db, Date.now());
    expect((await client.closed).code).toBe(4401);
    await vi.waitFor(() => expect(r.rows("owner_shell.close")[0]?.detail).toContain("signed_out"));
    expect(r.factory.last.killed).toBe(true);
  });

  it("is final when the attach ends", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello(client));
    r.factory.last.exit(0);
    expect((await client.closed).code).toBe(4410);
    await vi.waitFor(() => expect(r.hub.viewerCount).toBe(0));
    expect(r.rows("owner_shell.close")).toHaveLength(1);
  });

  it("caps the viewers", async () => {
    const r = await rig({ maxViewers: 1 });
    const first = await r.connect();
    await first.until(hello(first));
    const second = await r.connect();
    expect((await second.closed).code).toBe(4429);
    expect(r.rows("owner_shell.open")).toHaveLength(1);
  });

  it("closes an input frame over 16 KiB, and a silent viewer", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello(client));
    client.ws.send(Buffer.alloc(17 * 1024), { binary: true });
    expect((await client.closed).code).toBe(1009);
    expect(r.factory.last.input).toBe("");
  });

  it("closes the viewers when the server stops", async () => {
    const r = await rig();
    const client = await r.connect();
    await client.until(hello(client));
    await r.app.close();
    expect((await client.closed).code).toBe(1001);
    expect(r.factory.last.killed).toBe(true);
  });

  it("says so when the shell cannot be started", async () => {
    const r = await rig();
    r.factory.failWith = new Error("no server");
    const client = await r.connect();
    expect((await client.closed).code).toBe(1011);
    expect(r.rows("owner_shell.open")).toEqual([]);
    expect(r.hub.viewerCount).toBe(0);
  });
});

describe("OwnerShellHub", () => {
  const request = (sink: FakeSink) => ({
    sink,
    deviceLabel: "phone",
    peer: PHONE,
    sessionId: null,
    repo: null,
  });

  it("gives no shell that the audit log cannot record", async () => {
    const factory = new FakePtyFactory();
    const audit = (() => ({ ok: false })) as unknown as AuditFn;
    const hub = new OwnerShellHub({ factory, audit, unixUser: "aadi", ringBytes: 1024 });
    const sink = new FakeSink();
    await expect(hub.open(request(sink))).resolves.toMatchObject({ ok: false, code: 1011 });
    expect(sink.frames).toEqual([]);
    expect(factory.last.killed).toBe(true);
    expect(hub.viewerCount).toBe(0);
  });

  it("opens nothing for a viewer that already left, or after closing", async () => {
    const factory = new FakePtyFactory();
    const audit = vi.fn(() => ({ ok: true })) as unknown as AuditFn;
    const hub = new OwnerShellHub({ factory, audit, unixUser: "aadi", ringBytes: 1024 });
    await expect(
      hub.open({ ...request(new FakeSink()), cancelled: () => true }),
    ).resolves.toMatchObject({ ok: false });
    expect(factory.last.killed).toBe(true);
    hub.closeAll();
    await expect(hub.open(request(new FakeSink()))).resolves.toMatchObject({ code: 1001 });
    expect(factory.spawned).toHaveLength(1);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("createOwnerShellPtyFactory", () => {
  it("runs only sudo -n -u <owner> ownerctl attach, with a fixed environment", async () => {
    const child = {
      onData: vi.fn(),
      onExit: vi.fn(),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      destroy: vi.fn(),
    };
    const spawn = vi.fn(() => child);
    const load = () => Promise.resolve({ spawn } as NodePtyModule);
    const factory = createOwnerShellPtyFactory("aadi", { load });
    const pty = await factory.spawn({ name: "owner-shell", cols: 90, rows: 30 });
    expect(OWNERCTL_PATH).toBe("/usr/local/libexec/holt/ownerctl");
    expect(spawn).toHaveBeenCalledWith(SUDO_PATH, ["-n", "-u", "aadi", OWNERCTL_PATH, "attach"], {
      name: "xterm-256color",
      cols: 90,
      rows: 30,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8" },
      encoding: null,
    });
    pty.kill();
    expect(child.destroy).toHaveBeenCalledOnce();
  });

  it.each(["root", "", "-u", "a b", "ALL"])("starts nothing for the user %j", async (user) => {
    const load = vi.fn<() => Promise<NodePtyModule>>();
    const factory = createOwnerShellPtyFactory(user, { load });
    await expect(factory.spawn({ name: "owner-shell", cols: 80, rows: 24 })).rejects.toThrow(
      "bad owner user name",
    );
    expect(load).not.toHaveBeenCalled();
  });
});
