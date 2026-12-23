import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CorruptionError, formatWalLine, readWal } from "./wal.mjs";

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadSnapshot(snapshotPath) {
  if (!existsSync(snapshotPath)) {
    return { seq: 0, entries: new Map() };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(snapshotPath, "utf8"));
  } catch {
    throw new CorruptionError("Corrupt snapshot.json");
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Number.isInteger(parsed.seq) ||
    parsed.seq < 0 ||
    parsed.entries === null ||
    typeof parsed.entries !== "object" ||
    Array.isArray(parsed.entries)
  ) {
    throw new CorruptionError("Invalid snapshot.json schema");
  }

  const entries = new Map();
  for (const [key, item] of Object.entries(parsed.entries)) {
    if (
      item === null ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      !Object.hasOwn(item, "value") ||
      (item.expires_at !== null && (!Number.isInteger(item.expires_at) || item.expires_at < 0))
    ) {
      throw new CorruptionError(`Invalid snapshot entry for key "${key}"`);
    }
    entries.set(key, { value: item.value, expires_at: item.expires_at });
  }
  return { seq: parsed.seq, entries };
}

export function openStore(dir, options = {}) {
  const now = options.now ?? Date.now;
  mkdirSync(dir, { recursive: true });
  const snapshotPath = join(dir, "snapshot.json");
  const walPath = join(dir, "wal.jsonl");

  const snapshot = loadSnapshot(snapshotPath);
  const wal = readWal(walPath);

  const entries = snapshot.entries;
  let lastSeq = snapshot.seq;
  let walRecords = wal.records.length;

  for (const record of wal.records) {
    if (record.seq <= snapshot.seq) continue;
    if (record.op === "set") {
      entries.set(record.key, { value: record.value, expires_at: record.expires_at });
    } else {
      entries.delete(record.key);
    }
    if (record.seq > lastSeq) {
      lastSeq = record.seq;
    }
  }

  function isLive(entry) {
    return entry !== undefined && (entry.expires_at === null || entry.expires_at > now());
  }

  function liveCount() {
    let count = 0;
    for (const entry of entries.values()) {
      if (isLive(entry)) count += 1;
    }
    return count;
  }

  return {
    set(key, value, setOptions = {}) {
      if (typeof key !== "string" || key.length === 0) {
        throw new TypeError("key must be a non-empty string");
      }
      if (value === undefined) {
        throw new TypeError("value must not be undefined");
      }
      let expires_at = null;
      if (setOptions.ttlMs !== undefined) {
        if (
          typeof setOptions.ttlMs !== "number" ||
          !Number.isFinite(setOptions.ttlMs) ||
          setOptions.ttlMs <= 0
        ) {
          throw new RangeError("ttlMs must be a positive finite number");
        }
        expires_at = Math.floor(now()) + Math.floor(setOptions.ttlMs);
      }

      const seq = lastSeq + 1;
      const line = formatWalLine({ seq, op: "set", key, value, expires_at });
      appendFileSync(walPath, line, "utf8");
      lastSeq = seq;
      walRecords += 1;
      entries.set(key, { value, expires_at });
      return { seq, expires_at };
    },

    get(key) {
      const entry = entries.get(key);
      return isLive(entry) ? entry.value : undefined;
    },

    delete(key) {
      if (typeof key !== "string" || key.length === 0) {
        throw new TypeError("key must be a non-empty string");
      }
      const existed = isLive(entries.get(key));
      const seq = lastSeq + 1;
      const line = formatWalLine({ seq, op: "del", key, value: null, expires_at: null });
      appendFileSync(walPath, line, "utf8");
      lastSeq = seq;
      walRecords += 1;
      entries.delete(key);
      return existed;
    },

    list(listOptions = {}) {
      const prefix = listOptions.prefix;
      const keys = [];
      for (const [key, entry] of entries.entries()) {
        if (!isLive(entry)) continue;
        if (prefix !== undefined && !key.startsWith(prefix)) continue;
        keys.push(key);
      }
      keys.sort(cmpStr);
      return keys;
    },

    compact() {
      const liveEntries = {};
      let count = 0;
      for (const key of [...entries.keys()].sort(cmpStr)) {
        const entry = entries.get(key);
        if (isLive(entry)) {
          liveEntries[key] = { value: entry.value, expires_at: entry.expires_at };
          count += 1;
        } else {
          entries.delete(key);
        }
      }
      const tempPath = join(dir, `.snapshot.${randomUUID()}.tmp`);
      writeFileSync(
        tempPath,
        `${JSON.stringify({ seq: lastSeq, entries: liveEntries })}\n`,
        "utf8",
      );
      renameSync(tempPath, snapshotPath);
      writeFileSync(walPath, "", "utf8");
      walRecords = 0;
      return { seq: lastSeq, live_keys: count };
    },

    stats() {
      return {
        seq: lastSeq,
        live_keys: liveCount(),
        wal_records: walRecords,
        recovered_truncated: wal.truncated,
      };
    },
  };
}
