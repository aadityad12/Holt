import { createToken } from "./auth.mjs";

export function createShareRegistry() {
  const shares = new Map();

  return {
    create(relPath, options = {}, now = Date.now()) {
      const id = createToken();
      const maxDownloads =
        options.maxDownloads === undefined ? null : Math.max(0, Math.trunc(options.maxDownloads));
      const expiresAt =
        options.ttlMs === undefined ? null : now + Math.max(1, Math.trunc(options.ttlMs));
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
