import { createToken } from "./auth.mjs";

export function createShareRegistry() {
  const shares = new Map();

  return {
    create(relPath, options = {}, now = Date.now()) {
      if (typeof relPath !== "string" || relPath.length === 0) {
        throw new RangeError("relPath must be a non-empty string");
      }
      let maxDownloads = null;
      if (options.maxDownloads !== undefined && options.maxDownloads !== null) {
        if (
          typeof options.maxDownloads !== "number" ||
          !Number.isInteger(options.maxDownloads) ||
          options.maxDownloads < 0
        ) {
          throw new RangeError("maxDownloads must be a non-negative integer");
        }
        maxDownloads = options.maxDownloads;
      }
      let expiresAt = null;
      if (options.ttlMs !== undefined && options.ttlMs !== null) {
        if (
          typeof options.ttlMs !== "number" ||
          !Number.isFinite(options.ttlMs) ||
          options.ttlMs <= 0
        ) {
          throw new RangeError("ttlMs must be a positive finite number");
        }
        expiresAt = now + Math.trunc(options.ttlMs);
      }

      const id = createToken();
      const record = {
        id,
        relPath,
        createdAt: now,
        expiresAt,
        maxDownloads,
        downloads: 0,
      };
      shares.set(id, record);
      return { ...record };
    },

    peek(id, now = Date.now()) {
      const record = shares.get(id);
      if (!record) return null;
      if (record.expiresAt !== null && record.expiresAt <= now) {
        shares.delete(id);
        return null;
      }
      return { ...record };
    },

    consume(id, now = Date.now()) {
      const record = shares.get(id);
      if (!record) return null;
      if (record.expiresAt !== null && record.expiresAt <= now) {
        shares.delete(id);
        return null;
      }
      if (record.maxDownloads !== null && record.downloads > record.maxDownloads) {
        return null;
      }
      record.downloads += 1;
      return { ...record };
    },

    revoke(id) {
      return shares.delete(id);
    },

    count() {
      return shares.size;
    },
  };
}
