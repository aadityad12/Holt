import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function createToken() {
  return randomBytes(24).toString("base64url");
}

function sha256Bytes(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

export function verifyApiKey(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") {
    return false;
  }
  if (presented.length === 0 || expected.length === 0) {
    return false;
  }
  return timingSafeEqual(sha256Bytes(presented), sha256Bytes(expected));
}

export function createSessionStore() {
  const tokens = new Map();

  return {
    issue(userId, ttlMs, now = Date.now()) {
      if (typeof userId !== "string" || userId.length === 0) {
        throw new RangeError("userId must be a non-empty string");
      }
      if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("ttlMs must be a positive finite number");
      }
      const token = createToken();
      const record = {
        token,
        userId,
        createdAt: now,
        expiresAt: now + ttlMs,
        revoked: false,
      };
      tokens.set(token, record);
      return record;
    },

    revoke(token) {
      const record = tokens.get(token);
      if (!record) return false;
      record.revoked = true;
      return true;
    },

    authenticate(token, now = Date.now()) {
      if (typeof token !== "string" || token.length === 0) {
        return null;
      }
      const record = tokens.get(token);
      if (!record) return null;
      if (record.revoked && record.expiresAt <= now) {
        return null;
      }
      return { userId: record.userId, expiresAt: record.expiresAt };
    },
  };
}
