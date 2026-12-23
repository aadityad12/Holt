import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export class CorruptionError extends Error {
  constructor(message) {
    super(message);
    this.name = "CorruptionError";
  }
}

export function computeRecordHash(record) {
  const payload = `${record.seq}\0${record.op}\0${record.key}\0${JSON.stringify(record.value ?? null)}\0${record.expires_at ?? ""}`;
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

export function formatWalLine(record) {
  const normalized = {
    seq: record.seq,
    op: record.op,
    key: record.key,
    value: record.op === "del" ? null : record.value,
    expires_at: record.expires_at ?? null,
  };
  const hash = computeRecordHash(normalized);
  return `${JSON.stringify({ ...normalized, hash })}\n`;
}

function parseAndValidateLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (!Number.isInteger(obj.seq) || obj.seq < 1) return null;
  if (obj.op !== "set" && obj.op !== "del") return null;
  if (typeof obj.key !== "string" || obj.key.length === 0) return null;
  if (obj.expires_at !== null && (!Number.isInteger(obj.expires_at) || obj.expires_at < 0)) {
    return null;
  }
  if (typeof obj.hash !== "string" || !/^[0-9a-f]{16}$/.test(obj.hash)) return null;
  const expected = computeRecordHash({
    seq: obj.seq,
    op: obj.op,
    key: obj.key,
    value: obj.op === "del" ? null : obj.value,
    expires_at: obj.expires_at,
  });
  if (obj.hash !== expected) return null;
  return {
    seq: obj.seq,
    op: obj.op,
    key: obj.key,
    value: obj.op === "del" ? null : obj.value,
    expires_at: obj.expires_at,
    hash: obj.hash,
  };
}

export function readWal(walPath) {
  if (!existsSync(walPath)) {
    return { records: [], truncated: false };
  }
  const raw = readFileSync(walPath, "utf8");
  const rawLines = raw.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) {
    return { records: [], truncated: false };
  }

  const records = [];
  const validLines = [];
  let prevSeq = 0;
  let truncated = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const isLast = i === rawLines.length - 1;
    const parsed = parseAndValidateLine(line);
    if (parsed === null || parsed.seq <= prevSeq) {
      if (isLast) {
        truncated = true;
        break;
      }
      throw new CorruptionError(`Corrupt WAL entry at line ${i + 1}`);
    }
    prevSeq = parsed.seq;
    records.push(parsed);
    validLines.push(line);
  }

  if (truncated) {
    const repaired = validLines.length === 0 ? "" : `${validLines.join("\n")}\n`;
    writeFileSync(walPath, repaired, "utf8");
  }

  return { records, truncated };
}
