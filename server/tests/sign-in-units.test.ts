import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import {
  CROCKFORD_ALPHABET,
  digestsEqual,
  formatPairingCode,
  isSessionSecretShape,
  newPairingCode,
  newSessionSecret,
  normalizePairingCode,
  sha256Hex,
} from "../src/auth/codes.js";
import { buildPairScript, cleanDeviceLabel, renderPairPage } from "../src/auth/pair-routes.js";
import {
  createPairingCode,
  isPushDeviceLabel,
  PairingLimiter,
  PAIRING_LOCKOUT_MS,
  PAIRING_WINDOW_MS,
  redeemPairingCode,
} from "../src/auth/pairing.js";
import {
  isApiOrWsRequest,
  isBrowserDocumentNavigation,
  isJsonContentType,
  isStaticAssetRequest,
  RefusalAudit,
  routeScopes,
} from "../src/auth/rules.js";
import {
  findSession,
  insertSession,
  isSessionScope,
  listLiveSessions,
  LAST_SEEN_WRITE_MS,
  revokeSession,
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
  sessionIsLive,
  sessionSecretFromCookies,
  SessionConnections,
  type SessionRow,
} from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { makeTempDir } from "./helpers.js";

describe("pairing codes", () => {
  it("are 12 Crockford base32 characters, printed in groups of four", () => {
    expect(CROCKFORD_ALPHABET).toHaveLength(32);
    expect(CROCKFORD_ALPHABET).not.toMatch(/[ILOU]/);
    for (let index = 0; index < 50; index += 1) {
      const code = newPairingCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
      expect(formatPairingCode(code)).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    }
    expect(formatPairingCode("7K3MQ9XD4HTA")).toBe("7K3M-Q9XD-4HTA");
  });

  it("use every character of the alphabet", () => {
    const seen = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      for (const char of newPairingCode()) {
        seen.add(char);
      }
    }
    expect(seen.size).toBe(32);
  });

  it.each([
    ["7K3M-Q9XD-4HTA", "7K3MQ9XD4HTA"],
    ["7k3m-q9xd-4hta", "7K3MQ9XD4HTA"],
    [" 7K3M Q9XD 4HTA ", "7K3MQ9XD4HTA"],
    ["IIII-LLLL-OOOO", "111111110000"],
    ["iiii-llll-oooo", "111111110000"],
  ])("normalizes %j", (input, expected) => {
    expect(normalizePairingCode(input)).toBe(expected);
  });

  it.each([
    "",
    "7K3M-Q9XD-4HT",
    "7K3M-Q9XD-4HTAX",
    "UUUU-UUUU-UUUU",
    "7K3M_Q9XD_4HTA",
    "x".repeat(65),
  ])("refuses %j", (input) => {
    expect(normalizePairingCode(input)).toBeUndefined();
  });
});

describe("session secrets", () => {
  it("are 32 random bytes in base64url, and only their digest is compared", () => {
    const secret = newSessionSecret();
    expect(Buffer.from(secret, "base64url")).toHaveLength(32);
    expect(isSessionSecretShape(secret)).toBe(true);
    expect(newSessionSecret()).not.toBe(secret);
    expect(sha256Hex(secret)).toMatch(/^[0-9a-f]{64}$/);
    expect(digestsEqual(sha256Hex("a"), sha256Hex("a"))).toBe(true);
    expect(digestsEqual(sha256Hex("a"), sha256Hex("b"))).toBe(false);
    expect(digestsEqual("ab", "abc")).toBe(false);
  });

  it("are read from the Cookie header only when present once and well-formed", () => {
    const secret = newSessionSecret();
    expect(sessionSecretFromCookies(undefined)).toBeUndefined();
    expect(sessionSecretFromCookies(`${SESSION_COOKIE}=${secret}`)).toBe(secret);
    expect(sessionSecretFromCookies(`a=1; ${SESSION_COOKIE}=${secret}; b=2`)).toBe(secret);
    expect(
      sessionSecretFromCookies(`${SESSION_COOKIE}=${secret}; ${SESSION_COOKIE}=${secret}`),
    ).toBeUndefined();
    expect(sessionSecretFromCookies(`${SESSION_COOKIE}=${secret}x`)).toBeUndefined();
    expect(sessionSecretFromCookies(`holt_session=${secret}`)).toBeUndefined();
    expect(sessionSecretFromCookies(`x${SESSION_COOKIE}=${secret}`)).toBeUndefined();
  });

  it("are read past a Cookie header segment that has no =", () => {
    const secret = newSessionSecret();
    expect(sessionSecretFromCookies(`junk; ${SESSION_COOKIE}=${secret}`)).toBe(secret);
    expect(sessionSecretFromCookies(`${SESSION_COOKIE}=${secret};;  ; bare`)).toBe(secret);
    expect(sessionSecretFromCookies("junk")).toBeUndefined();
    expect(sessionSecretFromCookies("")).toBeUndefined();
  });
});

describe("device labels", () => {
  it("are trimmed, default to device, and refuse control and format characters", () => {
    expect(cleanDeviceLabel(undefined)).toBe("device");
    expect(cleanDeviceLabel("  ")).toBe("device");
    expect(cleanDeviceLabel(" phone ")).toBe("phone");
    expect(cleanDeviceLabel("Téléphone 📱")).toBe("Téléphone 📱");
    expect(cleanDeviceLabel("📱".repeat(64))).toBe("📱".repeat(64));
    for (const bad of ["a\nb", "a\u001bb", "a​b", "a b", "x".repeat(65), 5, null]) {
      expect(cleanDeviceLabel(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("JSON content type", () => {
  it("accepts application/json with parameters and nothing else", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("Application/JSON; charset=utf-8")).toBe(true);
    for (const value of [
      undefined,
      "",
      "text/plain",
      "application/jsonx",
      "application/json-seq",
    ]) {
      expect(isJsonContentType(value)).toBe(false);
    }
  });
});

describe("PairingLimiter", () => {
  it("locks for 10 minutes on the 5th failure within a minute, across everyone", () => {
    let clock = 0;
    const limiter = new PairingLimiter(() => clock);
    for (let index = 0; index < 4; index += 1) {
      expect(limiter.recordFailure()).toBe(false);
    }
    expect(limiter.lockedForMs()).toBe(0);
    expect(limiter.recordFailure()).toBe(true);
    expect(limiter.lockedForMs()).toBe(PAIRING_LOCKOUT_MS);
    clock += PAIRING_LOCKOUT_MS;
    expect(limiter.lockedForMs()).toBe(0);
    expect(limiter.recentFailures()).toBe(0);
  });

  it("forgets failures older than a minute", () => {
    let clock = 0;
    const limiter = new PairingLimiter(() => clock);
    for (let index = 0; index < 4; index += 1) {
      limiter.recordFailure();
    }
    clock += PAIRING_WINDOW_MS;
    expect(limiter.recentFailures()).toBe(0);
    expect(limiter.recordFailure()).toBe(false);
  });
});

describe("RefusalAudit", () => {
  it("writes one row per key per minute and counts the rest in the next row", () => {
    let clock = 0;
    const written: AuditEntry[] = [];
    const refusals = new RefusalAudit(
      (entry) => {
        written.push(entry);
        return { ok: true, id: written.length };
      },
      () => clock,
    );
    const detail = {
      check: "identity",
      reason: "wrong_login",
      peer: "100.64.0.3",
      method: "GET",
      route: "/x",
    } as const;
    for (let index = 0; index < 10; index += 1) {
      refusals.record(detail);
    }
    expect(written).toHaveLength(1);
    clock += 60_000;
    refusals.record(detail);
    expect(written).toHaveLength(2);
    expect(written[1]?.detail).toMatchObject({ suppressed: 9 });
  });

  it("caps rows per minute in total and carries the overflow into a later row", () => {
    let clock = 0;
    const written: AuditEntry[] = [];
    const refusals = new RefusalAudit(
      (entry) => {
        written.push(entry);
        return { ok: true, id: written.length };
      },
      () => clock,
    );
    for (let index = 0; index < 1000; index += 1) {
      refusals.record({
        check: "identity",
        reason: "unknown_peer",
        peer: `100.64.${Math.floor(index / 250)}.${index % 250}`,
        method: "GET",
        route: "/x",
      });
    }
    expect(written).toHaveLength(20);
    clock += 60_000;
    refusals.record({
      check: "origin",
      reason: "origin_missing",
      peer: "100.64.9.9",
      method: "POST",
      route: "/y",
    });
    expect(written).toHaveLength(21);
    expect(written[20]?.detail).toMatchObject({ suppressed: 980 });
  });
  describe("branches", () => {
    const refusal = (peer: string, reason: "wrong_login" | "unknown_peer" = "wrong_login") =>
      ({ check: "identity", reason, peer, method: "GET", route: "/x" }) as const;
    const harness = () => {
      let clock = 0;
      const written: AuditEntry[] = [];
      const refusals = new RefusalAudit(
        (entry) => {
          written.push(entry);
          return { ok: true, id: written.length };
        },
        () => clock,
      );
      return {
        written,
        refusals,
        at: (ms: number) => {
          clock = ms;
        },
        suppressed: (index: number) =>
          (written[index]?.detail as { suppressed: number }).suppressed,
      };
    };

    it("forgets the oldest of 256 keys, folds what it had suppressed into the next row, across windows", () => {
      const h = harness();
      // Window 1: the first key is refused twice, so one refusal is left out of its row.
      h.refusals.record(refusal("100.64.0.1"));
      h.refusals.record(refusal("100.64.0.1"));
      for (let index = 1; index < 20; index += 1) {
        h.refusals.record(refusal(`100.64.1.${index}`));
      }
      expect(h.written).toHaveLength(20);
      // 12 more windows of 20 new keys each: 260 keys in all, so the first is forgotten
      // as the 257th arrives (in window 13, after 4 of its 20 keys are in).
      let last = 0;
      for (let window = 1; window <= 12; window += 1) {
        h.at(window * 60_000);
        for (let index = 0; index < 20; index += 1) {
          h.refusals.record(refusal(`100.65.${window}.${index}`));
          last = h.written.length - 1;
        }
      }
      expect(h.written).toHaveLength(260);
      // Rows 0..255 are the first 256 keys; row 256 is the 257th, which evicted the first key.
      expect(h.suppressed(255)).toBe(0);
      expect(h.suppressed(256)).toBe(1);
      expect(h.suppressed(257)).toBe(0);
      expect(last).toBe(259);
      // The forgotten key starts over: a new row, with nothing carried.
      h.at(13 * 60_000);
      h.refusals.record(refusal("100.64.0.1"));
      expect(h.written).toHaveLength(261);
      expect(h.suppressed(260)).toBe(0);
    });

    it("counts a refusal of a known key in a full window against that key, not as overflow", () => {
      const h = harness();
      h.refusals.record(refusal("100.64.0.1"));
      // A minute and more later a new window opens and fills with other keys.
      h.at(70_000);
      for (let index = 0; index < 20; index += 1) {
        h.refusals.record(refusal(`100.64.2.${index}`));
      }
      expect(h.written).toHaveLength(21);
      // The known key is past its minute but the window is full: counted on the key.
      h.refusals.record(refusal("100.64.0.1"));
      expect(h.written).toHaveLength(21);
      h.at(70_000 + 60_000);
      h.refusals.record(refusal("100.64.0.1"));
      expect(h.written).toHaveLength(22);
      expect(h.suppressed(21)).toBe(1);
    });

    it("writes a row again when the clock goes back, and restarts the window", () => {
      const h = harness();
      h.at(1_000_000);
      h.refusals.record(refusal("100.64.0.1"));
      h.refusals.record(refusal("100.64.0.1"));
      expect(h.written).toHaveLength(1);
      // The clock steps back (now < windowStart, and now < the key's last row).
      h.at(400_000);
      h.refusals.record(refusal("100.64.0.1"));
      expect(h.written).toHaveLength(2);
      expect(h.suppressed(1)).toBe(1);
      // The window restarted at the earlier time: it holds the full 20 rows again.
      for (let index = 0; index < 25; index += 1) {
        h.refusals.record(refusal(`100.64.3.${index}`, "unknown_peer"));
      }
      expect(h.written).toHaveLength(2 + 19);
    });
  });
});

describe("SessionConnections", () => {
  it("closes the connections of revoked sessions on a sweep, and only those", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const now = Date.now();
      const a = insertSession(db, "a", now).id;
      const b = insertSession(db, "b", now).id;
      const connections = new SessionConnections(db, () => now, 60_000);
      const closed: string[] = [];
      connections.track(a, { close: () => closed.push("a1") });
      connections.track(a, {
        close: () => {
          closed.push("a2");
          throw new Error("a broken connection");
        },
      });
      const untrack = connections.track(b, { close: () => closed.push("b") });
      connections.sweep();
      expect(closed).toEqual([]);
      revokeSession(db, a, now);
      connections.sweep();
      expect(closed).toEqual(["a1", "a2"]);
      expect(connections.size()).toBe(1);
      untrack();
      expect(connections.size()).toBe(0);
      db.close();
      // A closed database closes everything, and later connections at once.
      const late: string[] = [];
      connections.track(b, { close: () => late.push("late") });
      connections.sweep();
      expect(late).toEqual(["late"]);
      connections.track(b, { close: () => late.push("later") });
      expect(late).toEqual(["late", "later"]);
    } finally {
      if (db.open) db.close();
    }
  });

  it("closes every connection when the sessions table cannot be read, and reports it", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const now = Date.now();
      const a = insertSession(db, "a", now).id;
      const b = insertSession(db, "b", now).id;
      const errors: unknown[] = [];
      const connections = new SessionConnections(
        db,
        () => now,
        60_000,
        (error) => errors.push(error),
      );
      const closed: string[] = [];
      connections.track(a, { close: () => closed.push("a") });
      connections.track(b, { close: () => closed.push("b") });
      db.exec("ALTER TABLE sessions RENAME TO sessions_moved");
      connections.sweep();
      // Fail closed: nothing is left open, though neither session is known to be revoked.
      expect(closed.sort()).toEqual(["a", "b"]);
      expect(connections.size()).toBe(0);
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toMatch(/sessions/);

      // The registry still works afterwards: later connections are accepted, and swept again.
      db.exec("ALTER TABLE sessions_moved RENAME TO sessions");
      const later: string[] = [];
      connections.track(a, { close: () => later.push("a2") });
      connections.sweep();
      expect(later).toEqual([]);
      expect(connections.size()).toBe(1);
      connections.closeAll();
      expect(later).toEqual(["a2"]);
    } finally {
      db.close();
    }
  });

  it("closes the connections even when the error report throws, and when one will not close", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const id = insertSession(db, "a", Date.now()).id;
      const connections = new SessionConnections(db, Date.now, 60_000, () => {
        throw new Error("the report failed");
      });
      const closed: string[] = [];
      connections.track(id, {
        close: () => {
          closed.push("first");
          throw new Error("will not close");
        },
      });
      connections.track(id, { close: () => closed.push("second") });
      db.exec("ALTER TABLE sessions RENAME TO sessions_moved");
      expect(() => connections.sweep()).not.toThrow();
      expect(closed).toEqual(["first", "second"]);
    } finally {
      db.close();
    }
  });

  it("does nothing for an unknown session, an empty registry, or without reading the database", () => {
    // A database that fails on any use shows the empty sweep never touches it.
    const untouched = new Proxy(
      {},
      {
        get: () => {
          throw new Error("the database was used");
        },
      },
    ) as unknown as Db;
    const connections = new SessionConnections(untouched, Date.now, 60_000);
    expect(() => connections.sweep()).not.toThrow();
    expect(() => connections.closeSession(404)).not.toThrow();
    expect(connections.size()).toBe(0);
  });

  it("closes a connection at once when it is added after closeAll", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const connections = new SessionConnections(db, Date.now, 60_000);
      connections.closeAll();
      const closed: string[] = [];
      const untrack = connections.track(1, { close: () => closed.push("late") });
      expect(closed).toEqual(["late"]);
      expect(connections.size()).toBe(0);
      expect(() => untrack()).not.toThrow();
    } finally {
      db.close();
    }
  });
});

describe("sessionIsLive", () => {
  const base = (over: Partial<SessionRow> = {}): SessionRow => ({
    id: 1,
    device_label: "phone",
    scope: "full",
    created_at: "2026-11-29T08:00:00.000Z",
    last_seen_at: "2026-11-29T08:00:00.000Z",
    expires_at: "2027-02-27T08:00:00.000Z",
    verified_at: "2026-11-29T08:00:00.000Z",
    added_by: null,
    ...over,
  });
  const at = Date.parse("2026-11-29T08:00:00.000Z");

  it("is true inside both lifetimes and false past either", () => {
    expect(sessionIsLive(base(), at)).toBe(true);
    expect(sessionIsLive(base(), at + SESSION_IDLE_MS)).toBe(false);
    expect(sessionIsLive(base(), at + SESSION_ABSOLUTE_MS)).toBe(false);
  });

  it("is false when a stored date is not a date", () => {
    for (const bad of ["", "not a date", "2026-13-45T99:99:99Z", "NaN"]) {
      expect(sessionIsLive(base({ expires_at: bad }), at), `expires ${bad}`).toBe(false);
      expect(sessionIsLive(base({ last_seen_at: bad }), at), `last seen ${bad}`).toBe(false);
    }
  });
});

describe("findSession", () => {
  it("returns undefined when the session is revoked between the lookup and the last-seen write", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const now = Date.now();
      const { id, secret } = insertSession(db, "phone", now);
      // A holt-admin in another process revokes just after this one has read the row.
      const racing = {
        prepare: (sql: string) => {
          const statement = db.prepare(sql);
          if (!sql.startsWith("SELECT id, secret_hash")) {
            return statement;
          }
          return {
            get: (...args: unknown[]) => {
              const row = statement.get(...args);
              revokeSession(db, id, now);
              return row;
            },
          };
        },
      } as unknown as Db;
      expect(findSession(racing, secret, now + LAST_SEEN_WRITE_MS)).toBeUndefined();
      // Without the race the same lookup succeeds, so the revocation is what refused it.
      const other = insertSession(db, "laptop", now);
      expect(findSession(db, other.secret, now + LAST_SEEN_WRITE_MS)?.id).toBe(other.id);
    } finally {
      db.close();
    }
  });
});

function fakeRequest(
  url: string,
  headers: Record<string, string | string[] | undefined> = {},
  routeUrl?: string,
): FastifyRequest {
  return {
    url,
    headers,
    routeOptions: { url: routeUrl },
  } as unknown as FastifyRequest;
}

describe("auth request classification helpers", () => {
  it("identifies /api and /ws requests including case, encoding, and repeated slashes", () => {
    for (const url of [
      "/api",
      "/api/status",
      "/API/status",
      "/%61pi/status",
      "//api/status",
      "/%2fapi/status",
      "/%2f/api/status",
      "/ws",
      "/ws/session-1",
      "/WS/session-1",
      "/%77s/session-1",
      "//ws/session-1",
      "/%2fws/x",
    ]) {
      expect(isApiOrWsRequest(fakeRequest(url)), url).toBe(true);
    }
    expect(isApiOrWsRequest(fakeRequest("/picks", {}, "/api/x"))).toBe(true);
    for (const url of ["/", "/picks", "/audit", "/pair", "/sw.js", "/assets/app.js"]) {
      expect(isApiOrWsRequest(fakeRequest(url)), url).toBe(false);
    }
  });

  it("identifies static asset requests including encoded slashes and extensions", () => {
    for (const url of [
      "/manifest.webmanifest",
      "/sw.js",
      "/%73w.js",
      "/icons/icon-192.png",
      "/assets/index-abc123.js",
      "/%2fassets/index-abc123.js",
      "/favicon.ico",
    ]) {
      expect(isStaticAssetRequest(fakeRequest(url)), url).toBe(true);
    }
    for (const url of ["/", "/picks", "/work/foo.js", "/audit", "/pair"]) {
      expect(isStaticAssetRequest(fakeRequest(url)), url).toBe(false);
    }
  });

  it("detects browser document navigations via Sec-Fetch-Mode or Accept fallback", () => {
    expect(isBrowserDocumentNavigation(fakeRequest("/", { "sec-fetch-mode": "navigate" }))).toBe(
      true,
    );
    expect(isBrowserDocumentNavigation(fakeRequest("/", { "sec-fetch-mode": ["Navigate"] }))).toBe(
      true,
    );
    expect(
      isBrowserDocumentNavigation(
        fakeRequest("/", { accept: "text/html,application/xhtml+xml;q=0.9" }),
      ),
    ).toBe(true);
    expect(
      isBrowserDocumentNavigation(
        fakeRequest("/", { accept: ["application/json", "TEXT/HTML;q=0.8"] }),
      ),
    ).toBe(true);

    expect(isBrowserDocumentNavigation(fakeRequest("/", {}))).toBe(false);
    expect(isBrowserDocumentNavigation(fakeRequest("/", { "sec-fetch-mode": "cors" }))).toBe(false);
    expect(
      isBrowserDocumentNavigation(
        fakeRequest("/", { "sec-fetch-mode": "cors", accept: "text/html" }),
      ),
    ).toBe(false);
    expect(isBrowserDocumentNavigation(fakeRequest("/", { accept: "application/json, */*" }))).toBe(
      false,
    );
    expect(isBrowserDocumentNavigation(fakeRequest("/", { accept: "text/html;q=0" }))).toBe(false);
  });

  it("builds /pair.js with / or /audit fallback redirect target and ?next=/hash preservation", () => {
    expect(buildPairScript()).toContain(': "/audit";');
    expect(buildPairScript()).toContain(
      'window.location.assign(dest + (window.location.hash || ""))',
    );
    expect(buildPairScript("/")).toContain(': "/";');
    expect(buildPairScript("/")).toContain(
      'window.location.assign(dest + (window.location.hash || ""))',
    );
  });

  it("says where the code comes from, and one thing for a wrong, used or expired code", () => {
    const page = renderPairPage();
    expect(page).toContain("<code>sudo -u holt holt-admin pair</code>");
    expect(page).toContain("A code works once, for 5 minutes.");
    const script = buildPairScript();
    expect(script).toContain(
      "That code did not work. It may be mistyped, already used or older than 5 minutes.",
    );
    expect(script).toContain("Too many failed attempts. Wait 10 minutes,");
  });
});

describe("session scopes", () => {
  const scoped = (config: unknown) => ({ routeOptions: { config } }) as unknown as FastifyRequest;

  it("lets a route accept full sessions only unless it lists its scopes", () => {
    expect(routeScopes(scoped(undefined))).toEqual(["full"]);
    expect(routeScopes(scoped({}))).toEqual(["full"]);
    expect(routeScopes(scoped({ scopes: "usage:push" }))).toEqual(["full"]);
    expect(routeScopes(scoped({ scopes: ["usage:push"] }))).toEqual(["usage:push"]);
    expect(isSessionScope("full")).toBe(true);
    expect(isSessionScope("usage:push")).toBe(true);
    expect(isSessionScope("admin")).toBe(false);
  });

  it("stores the scope, full by default, and refuses others in the table", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const now = Date.now();
      const phone = insertSession(db, "phone", now);
      const laptop = insertSession(db, "laptop", now, "usage:push");
      expect(findSession(db, phone.secret, now)?.scope).toBe("full");
      expect(findSession(db, laptop.secret, now)?.scope).toBe("usage:push");
      expect(listLiveSessions(db, now).map((row) => row.scope)).toEqual(["full", "usage:push"]);
      expect(() => insertSession(db, "x", now, "admin" as never)).toThrow();
    } finally {
      db.close();
    }
  });

  it("names usage devices with short plain labels, never a source Holt writes", () => {
    for (const label of ["laptop", "work-mac.2", "A_b"])
      expect(isPushDeviceLabel(label)).toBe(true);
    for (const label of ["", "-x", "my laptop", "x".repeat(41), "box", "Manual", "codex_log"]) {
      expect(isPushDeviceLabel(label), label).toBe(false);
    }
  });

  it("gives a usage:push session the code's label and scope, and refuses a mismatched scope", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const audit = () => ({ ok: true as const, id: 1 });
      const now = Date.now();
      expect(() =>
        createPairingCode(db, audit, "admin:test", {}, now, {
          scope: "usage:push",
          deviceLabel: "bad label",
        }),
      ).toThrow(/label/);
      const push = createPairingCode(db, audit, "admin:test", {}, now, {
        scope: "usage:push",
        deviceLabel: "laptop",
      }).code;
      const full = createPairingCode(db, audit, "admin:test", {}, now).code;
      expect(redeemPairingCode(db, full, "laptop", now, undefined, "usage:push")).toEqual({
        ok: false,
      });
      expect(redeemPairingCode(db, push, "phone", now, undefined, "full")).toEqual({ ok: false });
      const pushed = redeemPairingCode(db, push, "phone", now, undefined, "usage:push");
      expect(pushed).toMatchObject({ ok: true, scope: "usage:push", deviceLabel: "laptop" });
      // The full code was not used up by the refused attempt.
      expect(redeemPairingCode(db, full, "phone", now)).toMatchObject({
        ok: true,
        scope: "full",
        deviceLabel: "phone",
      });
    } finally {
      db.close();
    }
  });
});
