function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return Number(s);
  }
  return s;
}

export function parseFrontmatter(raw) {
  if (typeof raw !== "string") {
    throw new TypeError("Document must be a string");
  }
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: raw };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const endAtEof = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
  if (endAtEof === -1) {
    return { meta: {}, body: raw };
  }

  const meta = {};
  const fmBlock = normalized.slice(4, endAtEof);
  for (const line of fmBlock.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1);
    if (key) meta[key] = parseScalar(val);
  }
  const body = endIdx !== -1 ? normalized.slice(endIdx + 5) : "";
  return { meta, body };
}
