import { createContext, runInContext } from "node:vm";
import {
  createdPairingCodeSchema,
  devicesResponseSchema,
  encodeQr,
  pairingCodeStatusSchema,
  qrTerminal,
  setupStatusSchema,
} from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAudit, type AuditFn, type AuditRow } from "../src/audit.js";
import { buildPairScript } from "../src/auth/pair-routes.js";
import {
  BROWSER_CODE_WINDOW_MS,
  BROWSER_CODES_PER_WINDOW,
  cancelPairingCode,
  createBrowserPairingCode,
  createPairingCode,
  FULL_GRANT,
  getBrowserPairingCodeStatus,
  PAIRING_CODE_TTL_MS,
  PairingCodeLabelError,
  redeemPairingCode,
  type PairingGrant,
} from "../src/auth/pairing.js";
import {
  liveSession,
  revokeAllSessions,
  revokeSession,
  revokeSessionTree,
  SESSION_IDLE_MS,
  sessionSecretFromCookies,
  findSession,
  type SessionRow,
} from "../src/auth/sessions.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import { ChatService } from "../src/chat/service.js";
import { runCli } from "../src/cli.js";
import { openDatabase, type Db } from "../src/db.js";
import { registerDeviceRoutes } from "../src/devices/routes.js";
import { buildApp, sessionConnectionsOf, type HoltApp } from "../src/http.js";
import { localBrowserRequests } from "../src/identity/loopback.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { OwnerShellChecks } from "../src/owner-shell/checks.js";
import type { OwnerShellHub } from "../src/owner-shell/hub.js";
import type { PublishContext, PublishService } from "../src/publish/service.js";
import { ProviderReadinessService } from "../src/providers/readiness.js";
import { loadProviders } from "../src/sessions/providers.js";
import { registerSetupRoutes } from "../src/setup/routes.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { FakeSink } from "./terminal-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const LOCAL_ORIGIN = "https://holt.internal:844";
const LOGIN = "owner@example.com";
const START = Date.parse("2026-12-30T08:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const PUSH: PairingGrant = { scope: "usage:push", deviceLabel: "laptop" };
const CHAT = "holt-0a1b2c3d";

const iso = (ms: number): string => new Date(ms).toISOString();

interface Paired {
  cookie: string;
  session: SessionRow;
}

interface Rig {
  app: HoltApp;
  db: Db;
  audit: AuditFn;
  now: () => number;
  advance: (ms: number) => void;
  send: (
    method: InjectOptions["method"],
    url: string,
    cookie: string,
    payload?: unknown,
    headers?: Record<string, string>,
  ) => Promise<LightMyRequestResponse>;
  redeem: (code: string, label?: string) => Promise<LightMyRequestResponse>;
  /** Pairs a browser with a code of holt-admin. */
  direct: (label?: string, grant?: PairingGrant) => Promise<Paired>;
  /** Pairs a browser with a code made in `issuer`. */
  viaBrowser: (issuer: Paired, label?: string) => Promise<Paired>;
  rows: (action: string) => AuditRow[];
  /** What Publish was told about the sign-in. */
  publishes: PublishContext[];
  failingAudit: Set<string>;
}

async function withRig(test: (r: Rig) => Promise<void>): Promise<void> {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  let clock = START;
  const now = (): number => clock;
  const logger = createLogger("info", createLogCapture().stream);
  const real = createAudit({ db, logger, now: () => new Date(clock) });
  const failingAudit = new Set<string>();
  const audit: AuditFn = (entry) => (failingAudit.has(entry.action) ? { ok: false } : real(entry));
  const publishes: PublishContext[] = [];
  const config = makeConfig(root, { ntfy: { topic: "holt" } });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit, now },
    ownerShell: {
      checks: new OwnerShellChecks({
        config: {
          enabled: true,
          unix_user: "owner",
          max_session_age_hours: 12,
          socket_dir: "/srv/holt/owner-tmux",
        },
        clones: { clone: () => undefined, clones: () => [] },
        sessionFolder: () => undefined,
        now,
      }),
      hub: { closeAll: () => undefined } as unknown as OwnerShellHub,
      audit,
    },
    publish: {
      service: {
        publish: async (_request: unknown, context: PublishContext) => {
          publishes.push(context);
          return { ok: false, status: 409, reason: "test" };
        },
      } as unknown as PublishService,
    },
  });
  // Behind the same root request rules as every route of buildApp.
  void app.register(
    async (api) => {
      registerDeviceRoutes(api, {
        db,
        audit,
        now,
        publicOrigin: ORIGIN,
        ownerLogin: LOGIN,
        connections: sessionConnectionsOf(app),
      });
      registerSetupRoutes(api, { db, config, now, latexEnabled: () => false });
    },
    { prefix: "/api" },
  );
  const send: Rig["send"] = (method, url, cookie, payload, headers = {}) =>
    app.inject({
      method,
      url,
      headers: {
        cookie,
        ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }),
        ...headers,
      },
      ...(method === "GET" ? {} : { payload: JSON.stringify(payload ?? {}) }),
    } as InjectOptions);
  const redeem: Rig["redeem"] = (code, label = "phone") =>
    send("POST", "/api/pair", "", { code, device_label: label });
  const paired = async (code: string, label: string): Promise<Paired> => {
    const response = await redeem(code, label);
    expect(response.statusCode).toBe(200);
    const cookie = String(response.headers["set-cookie"]).split(";")[0] ?? "";
    const session = findSession(db, sessionSecretFromCookies(cookie) ?? "", clock);
    if (session === undefined) throw new Error("no session");
    return { cookie, session };
  };
  try {
    await test({
      app,
      db,
      audit,
      now,
      advance: (ms) => {
        clock += ms;
      },
      send,
      redeem,
      direct: (label = "desk", grant = FULL_GRANT) =>
        paired(createPairingCode(db, audit, "admin:test", {}, clock, grant).code, label),
      viaBrowser: async (issuer, label = "phone") => {
        const made = await send("POST", "/api/devices/pairing-codes", issuer.cookie);
        expect(made.statusCode).toBe(201);
        return paired(createdPairingCodeSchema.parse(made.json()).code, label);
      },
      rows: (action) =>
        db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[],
      publishes,
      failingAudit,
    });
  } finally {
    await app.close();
    db.close();
  }
}

/** A code made by `issuer`, or the refusal, without the HTTP layer. */
function make(r: Rig, issuer: Paired, grant: PairingGrant = FULL_GRANT) {
  return createBrowserPairingCode(r.db, r.audit, issuer.session, r.now(), grant);
}

function codeOf(result: ReturnType<typeof createBrowserPairingCode>): string {
  if (!result.ok) throw new Error(result.error);
  return result.code;
}

describe("the migration", () => {
  it("dates sessions from before it by their creation, as paired on the box", async () => {
    await withRig(async (r) => {
      r.db
        .prepare(
          "INSERT INTO sessions (secret_hash, device_label, created_at, last_seen_at, expires_at) " +
            "VALUES (?, 'old', ?, ?, ?)",
        )
        .run("a".repeat(64), iso(START - HOUR), iso(START), iso(START + HOUR));
      expect(liveSession(r.db, 1, START)).toMatchObject({
        verified_at: iso(START - HOUR),
        added_by: null,
      });
      expect(() => r.db.prepare("INSERT INTO setup_state (id) VALUES (2)").run()).toThrow(/CHECK/);
    });
  });
});

describe("a sign-in added by a browser", () => {
  it("is as old as its issuer for the owner shell and Publish, never fresh", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      expect(desk.session).toMatchObject({ verified_at: iso(START), added_by: null });
      r.advance(11 * HOUR);
      const phone = await r.viaBrowser(desk);
      expect(phone.session).toMatchObject({
        created_at: iso(START + 11 * HOUR),
        verified_at: iso(START),
        added_by: desk.session.id,
      });
      const publish = {
        session_id: CHAT,
        title: "T",
        body: "B",
        head: "a".repeat(40),
        attested: true,
      };
      expect((await r.send("GET", "/api/owner-shell", phone.cookie)).statusCode).toBe(200);

      // Two hours after it was paired, 13 after the box vouched for its issuer.
      r.advance(2 * HOUR);
      for (const { cookie } of [desk, phone]) {
        const shell = await r.send("GET", "/api/owner-shell", cookie);
        expect(shell.statusCode).toBe(403);
        expect(shell.json()).toMatchObject({ code: "stale_sign_in" });
        expect((await r.send("POST", "/api/publish", cookie, publish)).statusCode).toBe(409);
      }
      expect(r.publishes.map((context) => context.signedInAt)).toEqual([iso(START), iso(START)]);

      // A browser that is itself stale hands on nothing fresher.
      const late = await r.viaBrowser(desk, "tablet");
      expect((await r.send("GET", "/api/owner-shell", late.cookie)).statusCode).toBe(403);
      // Only a code of the box does.
      const fresh = await r.direct("desk again");
      expect((await r.send("GET", "/api/owner-shell", fresh.cookie)).statusCode).toBe(200);
    });
  });

  it("cannot add another browser, only a device that uploads usage", async () => {
    await withRig(async (r) => {
      const phone = await r.viaBrowser(await r.direct());
      const devices = await r.send("GET", "/api/devices", phone.cookie);
      expect(devices.json()).toMatchObject({ can_pair_browsers: false });
      const before = r.db.prepare("SELECT count(*) FROM pairing_codes").pluck().get();
      const refused = await r.send("POST", "/api/devices/pairing-codes", phone.cookie);
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toEqual({ error: "only_direct_session_can_pair" });
      expect(r.db.prepare("SELECT count(*) FROM pairing_codes").pluck().get()).toBe(before);

      // The row decides, not what the caller says about itself.
      const forged = { ...phone, session: { ...phone.session, added_by: null } };
      expect(make(r, forged)).toEqual({ ok: false, error: "only_direct_session_can_pair" });

      const push = await r.send("POST", "/api/devices/pairing-codes", phone.cookie, {
        scope: "usage:push",
        label: "laptop",
      });
      expect(push.statusCode).toBe(201);
      expect(push.json()).toMatchObject({ scope: "usage:push" });
      expect((await r.redeem(String(push.json().code))).json()).toEqual({
        paired: true,
        scope: "usage:push",
      });
    });
  });
});

describe("a code made in a browser", () => {
  it("dies with its issuer, and the caller is told nothing", async () => {
    await withRig(async (r) => {
      const wrong = await r.redeem("ZZZZ-ZZZZ-ZZZZ");
      const refused = async (code: string): Promise<void> => {
        const response = await r.redeem(code);
        expect(response.statusCode).toBe(401);
        expect(response.body).toBe(wrong.body);
        expect(response.headers["set-cookie"]).toBeUndefined();
      };
      const one = await r.direct();
      const first = codeOf(make(r, one));
      expect(revokeSession(r.db, one.session.id, r.now())).toBe(true);
      // The revocation uses the code up, and the redemption checks the issuer as well.
      expect(
        r.db.prepare("SELECT count(*) FROM pairing_codes WHERE used_at IS NULL").pluck().get(),
      ).toBe(0);
      await refused(first);
      r.db
        .prepare("UPDATE pairing_codes SET used_at = NULL WHERE created_by_session IS NOT NULL")
        .run();
      await refused(first);

      const two = await r.direct();
      const second = codeOf(make(r, two));
      revokeAllSessions(r.db, r.now());
      await refused(second);

      const three = await r.direct();
      r.advance(SESSION_IDLE_MS - 1000);
      const third = codeOf(make(r, three));
      r.advance(1000);
      expect(redeemPairingCode(r.db, third, "phone", r.now())).toEqual({ ok: false });
      expect(r.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(3);
    });
  });

  it("leaves a code of the box alone when a session or all are revoked", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const { code } = createPairingCode(r.db, r.audit, "admin:test", {}, r.now());
      revokeSession(r.db, desk.session.id, r.now());
      revokeAllSessions(r.db, r.now());
      expect((await r.redeem(code)).statusCode).toBe(200);
    });
  });

  it("replaces the issuer's earlier one, and nobody else's", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const other = await r.direct("other");
      const box = createPairingCode(r.db, r.audit, "admin:test", {}, r.now()).code;
      const others = codeOf(make(r, other));
      const first = codeOf(make(r, desk));
      const second = codeOf(make(r, desk));
      expect(redeemPairingCode(r.db, first, "x", r.now())).toEqual({ ok: false });
      for (const code of [second, others, box]) {
        expect(redeemPairingCode(r.db, code, "x", r.now()).ok).toBe(true);
        expect(redeemPairingCode(r.db, code, "x", r.now()).ok).toBe(false);
      }
    });
  });

  it("is limited to five an hour for each issuer, and a refusal keeps the last one", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      let last = "";
      for (let index = 0; index < BROWSER_CODES_PER_WINDOW; index += 1) {
        const made = await r.send("POST", "/api/devices/pairing-codes", desk.cookie);
        expect(made.statusCode).toBe(201);
        last = String(made.json().code);
        // Cancelling one does not give it back.
        if (index === 0) {
          const { id } = made.json() as { id: number };
          await r.send("DELETE", `/api/devices/pairing-codes/${id}`, desk.cookie);
        }
      }
      const refused = await r.send("POST", "/api/devices/pairing-codes", desk.cookie);
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: "rate_limited" });
      expect(make(r, desk, PUSH)).toEqual({ ok: false, error: "rate_limited" });
      expect(make(r, await r.direct("other")).ok).toBe(true);
      expect((await r.redeem(last)).statusCode).toBe(200);
      r.advance(BROWSER_CODE_WINDOW_MS);
      expect(make(r, desk).ok).toBe(true);
    });
  });

  it("is refused for a usage device, a dead session and a bad label", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const laptop = await r.direct("laptop", PUSH);
      expect(make(r, laptop)).toEqual({ ok: false, error: "issuer_not_allowed" });
      expect(make(r, laptop, PUSH)).toEqual({ ok: false, error: "issuer_not_allowed" });
      expect(make(r, desk, { scope: "usage:push", deviceLabel: "box" })).toEqual({
        ok: false,
        error: "invalid_label",
      });
      revokeSession(r.db, desk.session.id, r.now());
      expect(make(r, desk)).toEqual({ ok: false, error: "issuer_not_allowed" });
    });
  });

  it("is audited without the code, and not made when it cannot be", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const made = await r.send("POST", "/api/devices/pairing-codes", desk.cookie);
      const { code, expires_at: expiresAt } = createdPairingCodeSchema.parse(made.json());
      expect(expiresAt).toBe(iso(START + PAIRING_CODE_TTL_MS));
      const row = r.rows("pair.create").at(-1);
      expect(row).toMatchObject({
        actor: "owner",
        result: "ok",
        peer: "100.64.0.2",
        target: `session:${desk.session.id}`,
      });
      expect(JSON.parse(row?.detail ?? "")).toMatchObject({ scope: "full" });
      const stored = JSON.stringify([
        r.db.prepare("SELECT * FROM audit").all(),
        r.db.prepare("SELECT * FROM pairing_codes").all(),
      ]);
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replace(/-/g, ""));

      r.failingAudit.add("pair.create");
      expect((await r.send("POST", "/api/devices/pairing-codes", desk.cookie)).statusCode).toBe(
        500,
      );
      // Rolled back whole: the code it would have replaced still works.
      expect((await r.redeem(code)).statusCode).toBe(200);
    });
  });

  it("is refused for a usage device named like a pairing code, which is written nowhere", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const live = createPairingCode(r.db, r.audit, "admin:test", {}, r.now()).code;
      const everything = (): string =>
        JSON.stringify([
          r.db.prepare("SELECT * FROM audit").all(),
          r.db.prepare("SELECT * FROM pairing_codes").all(),
          r.db.prepare("SELECT * FROM sessions").all(),
        ]);
      const before = everything();
      for (const label of [
        // The shape of a code, which another server may have made.
        "7K3M-Q9XD-4HTA",
        "7k3m-q9xd-4hta",
        "7K3M.Q9XD.4HTA",
        "7K3MQ9XD4HTA",
        // With look-alike letters.
        "7K3M-Q9XD-OILA",
        // A code of this one, in any spelling and inside a longer name.
        live,
        `laptop-${live}`,
        `a_${live
          .toLowerCase()
          .match(/.{1,3}/g)
          ?.join(".")}`,
      ]) {
        const refused = await r.send("POST", "/api/devices/pairing-codes", desk.cookie, {
          scope: "usage:push",
          label,
        });
        expect(refused.statusCode, label).toBe(400);
        expect(refused.json(), label).toEqual({ error: "invalid_label" });
        expect(
          () =>
            createPairingCode(r.db, r.audit, "admin:test", {}, r.now(), {
              scope: "usage:push",
              deviceLabel: label,
            }),
          label,
        ).toThrow(PairingCodeLabelError);
      }
      expect(everything()).toBe(before);

      // Ordinary names are not codes, also when they have twelve letters and digits.
      for (const label of ["laptop", "macbook-pro-14", "work-mac-mini-2024"]) {
        const grant: PairingGrant = { scope: "usage:push", deviceLabel: label };
        expect(
          createPairingCode(r.db, r.audit, "admin:test", {}, r.now(), grant).code,
        ).toBeTruthy();
        expect(make(r, desk, grant).ok, label).toBe(true);
      }
    });
  });

  it("can be cancelled by its issuer alone", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const other = await r.direct("other");
      const made = createdPairingCodeSchema.parse(
        (await r.send("POST", "/api/devices/pairing-codes", desk.cookie)).json(),
      );
      const url = `/api/devices/pairing-codes/${made.id}`;
      expect((await r.send("DELETE", url, other.cookie)).statusCode).toBe(404);
      const cancelled = await r.send("DELETE", url, desk.cookie);
      expect(cancelled.json()).toEqual({ ok: true });
      expect(r.rows("pair.cancel")).toHaveLength(1);
      expect((await r.redeem(made.code)).statusCode).toBe(401);
      expect((await r.send("DELETE", url, desk.cookie)).statusCode).toBe(404);
      expect(cancelPairingCode(r.db, r.audit, made.id, desk.session.id, "")).toBe(false);
      for (const id of ["0", "x", "1e3", "-1", "9".repeat(16)]) {
        const bad = await r.send("DELETE", `/api/devices/pairing-codes/${id}`, desk.cookie);
        expect(bad.statusCode, id).toBe(404);
      }
      expect(r.rows("pair.cancel")).toHaveLength(1);
    });
  });
});

describe("the device routes", () => {
  it("only tells the issuer which session redeemed this exact code", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const other = await r.direct("other");
      const base = "/api/devices/pairing-codes";
      const made = createdPairingCodeSchema.parse((await r.send("POST", base, desk.cookie)).json());
      const url = `${base}/${made.id}`;
      const read = async () => {
        const response = await r.send("GET", url, desk.cookie);
        expect(response.statusCode).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-store");
        return pairingCodeStatusSchema.parse(response.json());
      };
      expect(await read()).toEqual({ id: made.id, status: "pending" });
      await r.viaBrowser(other, "another phone");
      expect(await read()).toEqual({ id: made.id, status: "pending" });
      expect(() => redeemPairingCode(r.db, made.code, "phone", r.now(), () => false)).toThrow(
        /audit/,
      );
      expect(await read()).toEqual({ id: made.id, status: "pending" });
      const paired = await r.redeem(made.code);
      expect(paired.statusCode).toBe(200);
      const secret = sessionSecretFromCookies(String(paired.headers["set-cookie"]));
      const session = findSession(r.db, secret ?? "", r.now());
      expect(session).toBeDefined();
      const redeemed = {
        id: made.id,
        status: "redeemed",
        device_label: "phone",
        session_id: session?.id,
      };
      expect(await read()).toEqual(redeemed);
      r.advance(PAIRING_CODE_TTL_MS);
      expect(await read()).toEqual(redeemed);
      for (const [cookie, id] of [
        [other.cookie, String(made.id)],
        [desk.cookie, "1"], // printed on the box
        [desk.cookie, "9999"],
        [desk.cookie, "0"],
        [desk.cookie, "1e3"],
        [desk.cookie, "9".repeat(16)],
      ] as const) {
        const missing = await r.send("GET", `${base}/${id}`, cookie);
        expect(missing.statusCode).toBe(404);
        expect(missing.json()).toEqual({ error: "not_found" });
      }
    });
  });

  it("reports replacement, cancellation and expiry independently", async () => {
    await withRig(async (r) => {
      const { cookie } = await r.direct();
      const base = "/api/devices/pairing-codes";
      const create = async () =>
        createdPairingCodeSchema.parse((await r.send("POST", base, cookie)).json()).id;
      const read = async (id: number) => (await r.send("GET", `${base}/${id}`, cookie)).json();
      const replaced = await create();
      const cancelled = await create();
      expect(await read(replaced)).toEqual({ id: replaced, status: "cancelled" });
      expect((await r.send("DELETE", `${base}/${cancelled}`, cookie)).statusCode).toBe(200);
      expect(await read(cancelled)).toEqual({ id: cancelled, status: "cancelled" });
      const expired = await create();
      r.advance(PAIRING_CODE_TTL_MS);
      expect(await read(expired)).toEqual({ id: expired, status: "expired" });
      expect(await read(cancelled)).toEqual({ id: cancelled, status: "cancelled" });
      expect(await read(replaced)).toEqual({ id: replaced, status: "cancelled" });
    });
  });

  it("keeps an expired code expired when it is cancelled or replaced", async () => {
    await withRig(async (r) => {
      const { cookie, session } = await r.direct();
      const base = "/api/devices/pairing-codes";
      const { id } = createdPairingCodeSchema.parse((await r.send("POST", base, cookie)).json());
      const read = async () => (await r.send("GET", `${base}/${id}`, cookie)).json();
      r.advance(PAIRING_CODE_TTL_MS);
      expect(cancelPairingCode(r.db, r.audit, id, session.id, "", r.now())).toBe(false);
      expect((await r.send("DELETE", `${base}/${id}`, cookie)).statusCode).toBe(404);
      expect(r.rows("pair.cancel")).toEqual([]);
      expect(await read()).toEqual({ id, status: "expired" });
      expect((await r.send("POST", base, cookie)).statusCode).toBe(201);
      expect(await read()).toEqual({ id, status: "expired" });
    });
  });

  it.each([
    ["one session", (r: Rig, id: number) => revokeSession(r.db, id, r.now())],
    ["all sessions", (r: Rig) => revokeAllSessions(r.db, r.now())],
  ])("cancels pending codes and keeps expired ones when %s end", async (_what, revoke) => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const idOf = (made: ReturnType<typeof make>): number => {
        if (!made.ok) throw new Error(made.error);
        return made.id;
      };
      const expired = idOf(make(r, desk));
      r.advance(PAIRING_CODE_TTL_MS);
      const pending = idOf(make(r, desk));
      revoke(r, desk.session.id);
      const status = (id: number) =>
        getBrowserPairingCodeStatus(r.db, id, desk.session.id, r.now())?.status;
      expect(status(pending)).toBe("cancelled");
      expect(status(expired)).toBe("expired");
      const row = (id: number) =>
        r.db.prepare("SELECT used_at, cancelled_at FROM pairing_codes WHERE id = ?").get(id);
      expect(row(pending)).toEqual({ used_at: iso(r.now()), cancelled_at: iso(r.now()) });
      expect(row(expired)).toEqual({ used_at: null, cancelled_at: null });
    });
  });

  it("list the signed-in devices without their secrets", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const phone = await r.viaBrowser(desk);
      const gone = await r.direct("gone");
      await r.direct("laptop", PUSH);
      revokeSession(r.db, gone.session.id, r.now());
      const response = await r.send("GET", "/api/devices", desk.cookie);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = devicesResponseSchema.parse(response.json());
      expect(body).toMatchObject({
        public_origin: ORIGIN,
        tailscale_login: LOGIN,
        can_pair_browsers: true,
      });
      expect(body.devices.map((d) => [d.device_label, d.scope, d.added_by, d.current])).toEqual([
        ["desk", "full", null, true],
        ["phone", "full", desk.session.id, false],
        ["laptop", "usage:push", null, false],
      ]);
      expect(response.body).not.toMatch(/hash|secret/);
      expect(response.body).not.toContain(phone.cookie.split("=")[1]);
    });
  });

  it("put the code in the fragment of public_origin, also for the box's own browser", async () => {
    await withRig(async (r) => {
      const check = (body: unknown): void => {
        const made = createdPairingCodeSchema.parse(body);
        expect(made.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
        expect(made.url).toBe(`${ORIGIN}/pair`);
        expect(made.qr_url).toBe(`${ORIGIN}/pair#code=${made.code}`);
      };
      const desk = await r.direct();
      const made = await r.send("POST", "/api/devices/pairing-codes", desk.cookie);
      expect(made.headers["cache-control"]).toBe("no-store");
      check(made.json());

      // As the box's own HTTPS listener hands over a request it let in.
      r.app.server.prependListener("request", (request) => localBrowserRequests.add(request));
      const base = await r.app.listen({ port: 0, host: "127.0.0.1" });
      const post = (origin: string) =>
        fetch(`${base}/api/devices/pairing-codes`, {
          method: "POST",
          headers: { origin, cookie: desk.cookie, "content-type": "application/json" },
          body: "{}",
        });
      expect((await post(ORIGIN)).status).toBe(403);
      const local = await post(LOCAL_ORIGIN);
      expect(local.status).toBe(201);
      check(await local.json());
    });
  });

  it("refuse a body that is not right", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      for (const body of [
        { scope: "admin" },
        { scope: "usage:push" },
        { scope: "usage:push", label: "box" },
        { scope: "usage:push", label: "my laptop" },
        { scope: "full", label: "phone" },
        { label: "phone" },
        { verified_at: iso(START) },
        [],
      ]) {
        const response = await r.send("POST", "/api/devices/pairing-codes", desk.cookie, body);
        expect(response.statusCode, JSON.stringify(body)).toBe(400);
      }
    });
  });

  it("sign a device out: its session, WebSockets and unused code end at once", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const other = await r.direct("other");
      const code = codeOf(make(r, other));
      const closed: string[] = [];
      const connections = sessionConnectionsOf(r.app);
      connections.track(other.session.id, { close: () => closed.push("other") });
      connections.track(desk.session.id, { close: () => closed.push("desk") });
      const url = `/api/devices/${other.session.id}`;
      expect((await r.send("DELETE", url, desk.cookie)).json()).toEqual({ ok: true });
      expect(closed).toEqual(["other"]);
      expect((await r.send("GET", "/api/devices", other.cookie)).statusCode).toBe(401);
      expect((await r.redeem(code)).statusCode).toBe(401);
      expect(r.rows("session.revoke")).toMatchObject([
        { actor: "owner", result: "ok", target: `session:${other.session.id}` },
      ]);
      for (const again of [url, "/api/devices/999", "/api/devices/x"]) {
        expect((await r.send("DELETE", again, desk.cookie)).statusCode).toBe(404);
      }
      expect(r.rows("session.revoke")).toHaveLength(1);
    });
  });

  it("sign out every device added from the one that is signed out, and their codes", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const other = await r.direct("other");
      const phone = await r.viaBrowser(other);
      const pushCode = async (issuer: Paired, label: string): Promise<string> => {
        const made = await r.send("POST", "/api/devices/pairing-codes", issuer.cookie, {
          scope: "usage:push",
          label,
        });
        expect(made.statusCode).toBe(201);
        return createdPairingCodeSchema.parse(made.json()).code;
      };
      expect((await r.redeem(await pushCode(phone, "laptop"))).statusCode).toBe(200);
      const laptop = r.db.prepare("SELECT max(id) FROM sessions").pluck().get() as number;
      const unused = await pushCode(phone, "second-laptop");
      const kept = await r.viaBrowser(desk, "tablet");

      const closed: string[] = [];
      const connections = sessionConnectionsOf(r.app);
      for (const [name, id] of [
        ["desk", desk.session.id],
        ["tablet", kept.session.id],
        ["other", other.session.id],
        ["phone", phone.session.id],
        ["laptop", laptop],
      ] as const) {
        connections.track(id, { close: () => closed.push(name) });
      }

      const url = `/api/devices/${other.session.id}`;
      expect((await r.send("DELETE", url, desk.cookie)).json()).toEqual({ ok: true });
      expect(closed).toEqual(["other", "phone", "laptop"]);
      for (const id of [other.session.id, phone.session.id, laptop]) {
        expect(liveSession(r.db, id, r.now())).toBeUndefined();
      }
      expect((await r.send("GET", "/api/devices", phone.cookie)).statusCode).toBe(401);
      expect(
        r.db.prepare("SELECT count(*) FROM pairing_codes WHERE used_at IS NULL").pluck().get(),
      ).toBe(0);
      expect((await r.redeem(unused)).statusCode).toBe(401);
      const [row, ...more] = r.rows("session.revoke");
      expect(more).toEqual([]);
      expect(JSON.parse(row?.detail ?? "")).toEqual({ session_id: other.session.id, count: 3 });

      // The one that signed it out, and what was added from that, stay.
      for (const { cookie } of [desk, kept]) {
        expect((await r.send("GET", "/api/devices", cookie)).statusCode).toBe(200);
      }
      expect(revokeSessionTree(r.db, other.session.id, r.now())).toEqual([]);
      // Signing out an added device leaves the one it was added from.
      expect(revokeSessionTree(r.db, kept.session.id, r.now())).toEqual([kept.session.id]);
      expect(liveSession(r.db, desk.session.id, r.now())).toBeDefined();
    });
  });

  const EVERY_ROUTE = [
    ["GET", "/api/devices"],
    ["GET", "/api/devices/pairing-codes/1"],
    ["POST", "/api/devices/pairing-codes"],
    ["DELETE", "/api/devices/pairing-codes/1"],
    ["DELETE", "/api/devices/1"],
    ["GET", "/api/setup"],
    ["PUT", "/api/setup"],
  ] as const;

  it.each(EVERY_ROUTE)("%s %s needs a full session, our Origin and JSON", async (method, url) => {
    await withRig(async (r) => {
      const desk = await r.direct();
      const laptop = await r.direct("laptop", PUSH);
      const status = async (cookie: string, headers?: Record<string, string>): Promise<number> =>
        (await r.send(method, url, cookie, undefined, headers)).statusCode;
      expect(await status(laptop.cookie)).toBe(403);
      expect(await status("")).toBe(401);
      expect(await status(desk.cookie, { origin: "https://evil.example.com" })).toBe(403);
      if (method !== "GET") {
        expect(await status(desk.cookie, { "content-type": "text/plain" })).toBe(415);
      }
      expect(liveSession(r.db, desk.session.id, r.now())).toBeDefined();
      expect(r.db.prepare("SELECT count(*) FROM setup_state").pluck().get()).toBe(0);
    });
  });
});

describe("the setup routes", () => {
  function insertChat(db: Db): void {
    db.prepare(
      "INSERT INTO agent_sessions (id, mode, provider, tmux_name, status, dir, started_at, " +
        "started_by, kind, title, start_request_id) " +
        "VALUES (?, 'draft', 'claude', ?, 'running', '/tmp/x', ?, 'owner', 'chat', 'First', 'r1')",
    ).run(CHAT, CHAT, iso(START));
  }

  it("derive the state from the database and the config", async () => {
    await withRig(async (r) => {
      const desk = await r.direct();
      await r.direct("laptop", PUSH);
      const read = async () => {
        const response = await r.send("GET", "/api/setup", desk.cookie);
        expect(response.headers["cache-control"]).toBe("no-store");
        return setupStatusSchema.parse(response.json());
      };
      // A usage device is not a second browser.
      expect(await read()).toEqual({
        dismissed: false,
        has_paired_second_device: false,
        has_completed_chat: false,
        first_task_session_id: null,
        optional: { ntfy_configured: true, latex_enabled: false, scout_connected: true },
        public_origin: ORIGIN,
      });
      const phone = await r.viaBrowser(desk);
      expect((await read()).has_paired_second_device).toBe(true);
      revokeSession(r.db, phone.session.id, r.now());
      expect((await read()).has_paired_second_device).toBe(false);

      insertChat(r.db);
      const event = r.db.prepare(
        "INSERT INTO chat_events (session_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, '{}')",
      );
      event.run(CHAT, 1, iso(START), "user_message");
      event.run(CHAT, 2, iso(START), "error");
      expect((await read()).has_completed_chat).toBe(false);
      // A turn that failed ends with a result too.
      event.run(CHAT, 3, iso(START), "result");
      expect((await read()).has_completed_chat).toBe(false);
      event.run(CHAT, 4, iso(START), "assistant_text");
      event.run(CHAT, 5, iso(START), "result");
      expect((await read()).has_completed_chat).toBe(true);
    });
  });

  it("do not count a turn that failed for its sign-in, which stays expired until one works", async () => {
    await withRig(async (r) => {
      const { cookie } = await r.direct();
      insertChat(r.db);
      const providers = loadProviders({
        claude: { argv: ["claude"], prompt: "", supports_read_only: true, read_only_args: [] },
      });
      const models = new ChatModelRegistry(r.db, providers);
      const readiness = new ProviderReadinessService({
        providers,
        models,
        probe: async () => "ready",
        now: r.now,
      });
      const launcher = new FakeChatLauncher();
      const chat = new ChatService({
        db: r.db,
        launcher,
        audit: r.audit,
        models,
        providerReadiness: readiness,
        sessions: {
          get: (id) => ({ id, kind: "chat", status: "running" }) as never,
          attachViewer: async () => ({ ok: true, session: { id: CHAT } as never }),
          detachViewer: () => undefined,
        },
      });
      await chat.start({
        id: CHAT,
        dir: "/tmp/x",
        mode: "draft",
        permission: "edit",
        command: "claude",
        args: [],
        env: {},
      });
      const opened = await chat.open({
        sessionId: CHAT,
        sink: new FakeSink(),
        deviceLabel: "desk",
        peer: "",
      });
      if (!opened.ok) throw new Error("not opened");
      const proc = launcher.last;
      /** One turn, ended the way the runners end one. */
      const turn = (event: object): void => {
        const before = proc.sent("user_message").length;
        opened.viewer.message({ type: "user_message", text: "Hello" });
        expect(proc.sent("user_message")).toHaveLength(before + 1);
        proc.say(event);
        proc.say({ type: "status", state: "idle" });
        proc.say({ type: "result", duration: 1, turns: 1 });
      };
      const state = async () => ({
        claude: (await readiness.list())[0]?.state,
        completed: setupStatusSchema.parse((await r.send("GET", "/api/setup", cookie)).json())
          .has_completed_chat,
      });
      const signedOut = {
        type: "error",
        message: "Claude is not signed in on this server. Sign in once as the agent user.",
      };
      const answer = { type: "assistant_text", text: "Hello." };

      turn(signedOut);
      expect(chat.events(CHAT).map((event) => event.type)).toEqual(
        expect.arrayContaining(["error", "result"]),
      );
      expect(await state()).toEqual({ claude: "sign_in_expired", completed: false });
      // Still so after a second one, and the turn after it is judged on its own.
      turn(signedOut);
      expect(await state()).toEqual({ claude: "sign_in_expired", completed: false });
      turn(answer);
      expect(await state()).toEqual({ claude: "ready", completed: true });

      // A failure that no result followed does not weigh on the next turn.
      proc.say(signedOut);
      expect((await state()).claude).toBe("sign_in_expired");
      turn(answer);
      expect((await state()).claude).toBe("ready");
      await chat.stop(CHAT);
    });
  });

  it("keep what the guide remembers, one field at a time", async () => {
    await withRig(async (r) => {
      const { cookie } = await r.direct();
      const put = async (body: unknown) => r.send("PUT", "/api/setup", cookie, body);
      expect((await put({ first_task_session_id: CHAT })).json()).toMatchObject({
        dismissed: false,
        first_task_session_id: CHAT,
      });
      expect((await put({ dismissed: true })).json()).toMatchObject({
        dismissed: true,
        first_task_session_id: CHAT,
      });
      expect((await put({ dismissed: false, first_task_session_id: null })).json()).toMatchObject({
        dismissed: false,
        first_task_session_id: null,
      });
      for (const body of [
        {},
        { dismissed: "yes" },
        { first_task_session_id: "../x" },
        { dismissed: true, extra: 1 },
      ]) {
        expect((await put(body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      expect((await r.send("GET", "/api/setup", cookie)).json()).toMatchObject({
        dismissed: false,
      });
    });
  });
});

describe("/pair.js with a scanned code", () => {
  const CODE = "ABCD-EFGH-JKLM";

  interface PageOptions {
    hash?: string;
    search?: string;
    userAgent?: string;
    touch?: number;
    label?: string;
    status?: number;
  }

  /** Runs the served script on just enough of a page. */
  function open(options: PageOptions = {}) {
    const input = { value: "" };
    const label = { value: options.label ?? "" };
    const status = { textContent: "" };
    let focused = 0;
    const button = {
      disabled: true,
      focus: () => {
        // A disabled button cannot take the focus.
        expect(button.disabled).toBe(false);
        focused += 1;
      },
    };
    const listeners = new Map<string, (event: { preventDefault: () => void }) => void>();
    const form = {
      querySelector: () => button,
      addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    };
    const elements: Record<string, unknown> = {
      pair: form,
      status,
      code: input,
      device_label: label,
    };
    const location = {
      origin: ORIGIN,
      pathname: "/pair",
      search: options.search ?? "",
      hash: options.hash ?? "",
      assigned: [] as string[],
      assign: (url: string) => location.assigned.push(url),
    };
    const replaced: string[] = [];
    const fetched: { url: string; body: unknown }[] = [];
    const window = {
      location,
      addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    };
    const context = {
      window,
      history: {
        replaceState: (_state: unknown, _title: string, url: string) => {
          replaced.push(url);
          location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
        },
      },
      navigator: { userAgent: options.userAgent ?? "", maxTouchPoints: options.touch ?? 0 },
      document: { getElementById: (id: string) => elements[id] ?? null },
      URL,
      URLSearchParams,
      FormData: class {
        get(name: string): string {
          return name === "code" ? input.value : label.value;
        }
      },
      fetch: async (url: string, init: { body: string }) => {
        fetched.push({ url, body: JSON.parse(init.body) });
        const code = options.status ?? 200;
        return { ok: code === 200, status: code };
      },
    };
    runInContext(buildPairScript("/"), createContext(context));
    return {
      input,
      label,
      status,
      button,
      location,
      replaced,
      fetched,
      focused: () => focused,
      fire: async (name: string) => {
        listeners.get(name)?.({ preventDefault: () => undefined });
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
  }

  it("takes the code out of the address, fills the form in and waits", async () => {
    const page = open({ hash: `#code=${CODE}`, search: "?next=%2Fwork" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.replaced).toEqual(["/pair?next=%2Fwork"]);
    expect(page.input.value).toBe(CODE);
    expect(page.button.disabled).toBe(false);
    expect(page.focused()).toBe(1);
    expect(page.fetched).toEqual([]);
    expect(page.location.assigned).toEqual([]);

    await page.fire("submit");
    expect(page.fetched).toEqual([{ url: "/api/pair", body: { code: CODE, device_label: "" } }]);
    expect(page.location.assigned).toEqual(["/work"]);
  });

  it.each([
    [`#approval-ap_1&code=${CODE}`, "#approval-ap_1"],
    [`#code=${CODE}&tab=files&x=%20`, "#tab=files&x=%20"],
    [`#a=1&CODE=${CODE}&code=other&b`, "#a=1&b"],
    [`#%63ode=${CODE.replace(/-/g, "%2D")}`, ""],
  ])("keeps the rest of the fragment of %s", async (hash, kept) => {
    const page = open({ hash });
    expect(page.input.value).toBe(CODE);
    expect(page.replaced).toEqual([`/pair${kept}`]);
    await page.fire("submit");
    expect(page.location.assigned).toEqual([`/${kept}`]);
  });

  it.each([
    ["/work", "/work"],
    ["/work?tab=files&q=a%20b", "/work?tab=files&q=a%20b"],
    ["/work/../inbox", "/inbox"],
    ["/sessions/holt-1#code=SECRET", "/sessions/holt-1"],
    // A browser drops the tab, which makes this "//evil.example".
    ["/\t/evil.example", "/"],
    ["/%09/evil.example", "/"],
    ["/\n/evil.example", "/"],
    ["/%0d%0a/evil.example", "/"],
    ["/%7f/evil.example", "/"],
    ["/\u0000/evil.example", "/"],
    ["//evil.example", "/"],
    ["/\\evil.example", "/"],
    // Ours as written, but its path alone is "//evil.example".
    ["/.//evil.example", "/"],
    ["/%2e//evil.example", "/"],
    ["/x/..//evil.example", "/"],
    ["https://evil.example/", "/"],
    ["javascript:alert(1)", "/"],
    ["work", "/"],
    ["/%zz", "/"],
    ["/pair", "/"],
    ["/x/../pair?next=/work", "/"],
    ["", "/"],
  ])("goes from next=%j to %s", async (next, expected) => {
    const page = open({
      hash: `#code=${CODE}&tab=1`,
      search: `?next=${encodeURIComponent(next)}`,
    });
    await page.fire("submit");
    expect(page.location.assigned).toEqual([`${expected}#tab=1`]);
    expect(new URL(page.location.assigned[0] ?? "", ORIGIN).origin).toBe(ORIGIN);
  });

  it("refuses a next that is written with a percent-encoded tab in the address", async () => {
    for (const search of ["?next=/%09/evil.example", "?next=/%2509/evil.example"]) {
      const page = open({ hash: `#code=${CODE}`, search });
      await page.fire("submit");
      expect(page.location.assigned).toEqual(["/"]);
    }
  });

  it("does nothing to an address without a code", async () => {
    for (const hash of ["", "#approval-ap_1", "#barcode=1", "#code"]) {
      const page = open({ hash, userAgent: "iPhone" });
      expect(page.replaced).toEqual([]);
      expect(page.input.value).toBe("");
      expect(page.label.value).toBe("");
      expect(page.focused()).toBe(0);
      page.input.value = CODE;
      await page.fire("submit");
      expect(page.location.assigned).toEqual([`/${hash}`]);
    }
  });

  it("scrubs a code that arrives later, also between the submit and the redirect", async () => {
    const page = open({ status: 401 });
    page.location.hash = `#code=${CODE}`;
    await page.fire("hashchange");
    expect(page.input.value).toBe(CODE);
    expect(page.location.hash).toBe("");
    expect(page.fetched).toEqual([]);
    await page.fire("submit");
    expect(page.location.assigned).toEqual([]);
    expect(page.status.textContent).toContain("That code did not work");

    const raced = open({ hash: `#code=${CODE}` });
    raced.location.hash = "#code=SECOND";
    await raced.fire("submit");
    expect(raced.location.assigned).toEqual(["/"]);
  });

  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)", 5, "iPhone"],
    ["Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X)", 5, "iPad"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5, "iPad"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0, "Mac"],
    ["Mozilla/5.0 (Linux; Android 16; Pixel 10)", 5, "Android"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", 0, "Windows"],
    ["Mozilla/5.0 (X11; Linux x86_64)", 0, "Linux"],
    ["something else", 0, ""],
  ])("names the device of %s (%s touch points) %s", (userAgent, touch, name) => {
    expect(open({ hash: `#code=${CODE}`, userAgent, touch }).label.value).toBe(name);
    const typed = open({ hash: `#code=${CODE}`, userAgent, touch, label: "mine" });
    expect(typed.label.value).toBe("mine");
  });
});

describe("holt-admin pair --qr", () => {
  function prepared(origin: string): NodeJS.ProcessEnv {
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    db.close();
    const config = join(root, "config.toml");
    writeFileSync(
      config,
      `public_origin = "${origin}"\ndata_dir = "${root}"\n[listen]\n` +
        `web_socket = "${root}/web.sock"\nagent_socket = "${root}/agent.sock"\n` +
        `[owner]\ntailscale_login = "${LOGIN}"\n`,
    );
    return { HOLT_CONFIG: config };
  }

  async function run(args: string[], isTTY?: boolean, origin = ORIGIN) {
    const out = createLogCapture();
    const code = await runCli(args, {
      env: prepared(origin),
      stdout: { ...out.stream, ...(isTTY === undefined ? {} : { isTTY }) },
      stderr: createLogCapture().stream,
    });
    const text = out.text();
    const printed = /^ {4}(\S{14})$/m.exec(text)?.[1] ?? "";
    return {
      code,
      text,
      printed,
      qr: origin === ORIGIN ? qrTerminal(encodeQr(`${ORIGIN}/pair#code=${printed}`)) : "",
    };
  }

  it("prints the QR code of the pairing link when asked, or on a terminal", async () => {
    const asked = await run(["pair", "--qr"]);
    expect(asked.code).toBe(0);
    expect(asked.text.endsWith(asked.qr)).toBe(true);
    const terminal = await run(["pair"], true);
    expect(terminal.text).toContain("\u001b[48;5;16;38;5;231m");
    // eslint-disable-next-line no-control-regex
    expect(terminal.text.replace(/\u001b\[[0-9;]*m/g, "").endsWith(terminal.qr)).toBe(true);
  });

  it("prints the code alone when the address is too long for a QR code", async () => {
    const origin = `https://${`${"a".repeat(60)}.`.repeat(4)}ts.net`.padEnd(255, "x");
    expect(new URL(origin).origin).toBe(origin);
    expect(() => encodeQr(`${origin}/pair#code=7K3M-Q9XD-4HTA`)).toThrow(RangeError);
    for (const [args, isTTY] of [
      [["pair", "--qr"], undefined],
      [["pair"], true],
    ] as const) {
      const result = await run([...args], isTTY, origin);
      expect(result.code).toBe(0);
      expect(result.printed).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
      expect(result.text).toContain(`Open ${origin}/pair on the device and enter the code.`);
      expect(result.text).toContain("The address is too long for a QR code.");
      expect(result.text).not.toMatch(/[█▀▄]/);
    }
  });

  it("prints none in a pipe, with --no-qr, or for a usage device", async () => {
    const push = ["pair", "--scope", "usage:push", "--label", "laptop"];
    for (const [args, isTTY] of [
      [["pair"], undefined],
      [["pair", "--no-qr"], true],
      [push, true],
    ] as const) {
      const result = await run([...args], isTTY);
      expect(result.code).toBe(0);
      expect(result.text).not.toMatch(/[█▀▄]/);
      expect(result.text).not.toContain("#code=");
    }
    expect((await run([...push, "--qr"])).code).toBe(64);
    expect((await run(["pair", "--qr", "--no-qr"])).code).toBe(64);
  });
});
