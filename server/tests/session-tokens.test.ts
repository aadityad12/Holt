import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { bearerToken, hashToken, SessionTokens } from "../src/events/tokens.js";
import { migrate } from "../src/migrate.js";
import { redactText } from "../src/redact.js";
import { makeTempDir } from "./helpers.js";

function setup() {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const at = new Date().toISOString();
  for (const id of ["holt-00000001", "holt-00000002"]) {
    db.prepare(
      "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by) " +
        "VALUES (?, 'o/r#1', 'o__r__1', ?, 'draft', 'claude', ?, 'running', ?, '/b', ?, 'owner')",
    ).run(id, `o/${id}`, id, `/d/${id}`, at);
  }
  return { db, tokens: new SessionTokens(db) };
}

describe("SessionTokens", () => {
  it("makes 32 random bytes, and keeps only their SHA-256", () => {
    const { db, tokens } = setup();
    const a = tokens.issue("holt-00000001");
    const b = tokens.issue("holt-00000002");
    expect(a).toMatch(/^hst_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    const rows = db.prepare("SELECT * FROM session_tokens ORDER BY session_id").all();
    expect(rows).toEqual([
      expect.objectContaining({
        session_id: "holt-00000001",
        token_hash: createHash("sha256").update(a).digest("hex"),
        revoked_at: null,
      }),
      expect.objectContaining({ session_id: "holt-00000002", token_hash: hashToken(b) }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(a.slice(4));
  });

  it("checks a token to its own session, and refuses the missing, unknown and revoked", () => {
    const { tokens } = setup();
    const a = tokens.issue("holt-00000001");
    expect(tokens.check(a)).toEqual({ ok: true, sessionId: "holt-00000001" });
    expect(tokens.check(undefined)).toEqual({ ok: false, reason: "missing" });
    expect(tokens.check(`hst_${"0".repeat(64)}`)).toEqual({ ok: false, reason: "unknown" });
    tokens.revoke("holt-00000001");
    expect(tokens.check(a)).toEqual({ ok: false, reason: "revoked" });
  });

  it("replaces the token of a session, and the old one stops working", () => {
    const { tokens } = setup();
    const first = tokens.issue("holt-00000001");
    const second = tokens.issue("holt-00000001");
    expect(tokens.check(first)).toEqual({ ok: false, reason: "unknown" });
    expect(tokens.check(second)).toEqual({ ok: true, sessionId: "holt-00000001" });
  });

  it("is redacted from any text the moment it is made, and by its shape after a restart or revocation", () => {
    const { tokens } = setup();
    const token = tokens.issue("holt-00000001");
    expect(redactText(`failed: ${token}`)).toBe("failed: [redacted]");
    tokens.revoke("holt-00000001");
    expect(redactText(`failed: ${token}`)).toBe("failed: [redacted]");
    const forgotten = `hst_${"ab".repeat(32)}`;
    expect(redactText(`failed: ${forgotten}`)).toBe("failed: [redacted]");
  });

  it("refuses a token for a session that does not exist", () => {
    const { tokens } = setup();
    expect(() => tokens.issue("holt-0000ffff")).toThrow(/FOREIGN KEY/);
  });
});

describe("bearerToken", () => {
  const token = `hst_${"a1".repeat(32)}`;
  it("takes exactly one well-formed bearer token", () => {
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    for (const bad of [
      undefined,
      "",
      token,
      `bearer ${token}`,
      `Bearer  ${token}`,
      `Bearer ${token} `,
      `Bearer ${token}x`,
      `Bearer ${token.slice(1)}`,
      `Bearer ${"x".repeat(5000)}`,
      ["Bearer a"],
    ]) {
      expect(bearerToken(bad), String(bad)).toBeUndefined();
    }
  });
});
