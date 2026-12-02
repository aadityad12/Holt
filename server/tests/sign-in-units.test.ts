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
import { cleanDeviceLabel } from "../src/auth/pair-routes.js";
import { PairingLimiter, PAIRING_LOCKOUT_MS, PAIRING_WINDOW_MS } from "../src/auth/pairing.js";
import { isJsonContentType, RefusalAudit } from "../src/auth/rules.js";
import {
  insertSession,
  revokeSession,
  SESSION_COOKIE,
  sessionSecretFromCookies,
  SessionConnections,
} from "../src/auth/sessions.js";
import { openDatabase } from "../src/db.js";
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

  it("keeps connections open when the sessions table cannot be read for a moment", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const id = insertSession(db, "a", Date.now()).id;
      const connections = new SessionConnections(db, Date.now, 60_000);
      let closed = false;
      connections.track(id, {
        close: () => {
          closed = true;
        },
      });
      db.exec("ALTER TABLE sessions RENAME TO sessions_moved");
      connections.sweep();
      expect(closed).toBe(false);
      connections.closeAll();
      expect(closed).toBe(true);
    } finally {
      db.close();
    }
  });
});
