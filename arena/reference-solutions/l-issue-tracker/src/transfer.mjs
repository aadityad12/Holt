import {
  detectCycleInMap,
  TrackerError,
  validateAssignee,
  validateBody,
  validateLabels,
  validatePriority,
  validateStatus,
  validateTitle,
} from "./store.mjs";

const CSV_HEADERS = [
  "id",
  "title",
  "status",
  "priority",
  "assignee",
  "labels",
  "blocked_by",
  "created_at",
  "updated_at",
  "closed_at",
  "body",
];

function csvEscape(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
    } else if (ch === '"') {
      if (field.length > 0) {
        throw new TrackerError("IMPORT_ERROR", "Unexpected quote inside unquoted CSV field");
      }
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (inQuotes) {
    throw new TrackerError("IMPORT_ERROR", "Unclosed quote in CSV");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function exportIssues(tracker, options = {}) {
  const format = options.format ?? "json";
  if (format !== "json" && format !== "jsonl" && format !== "csv") {
    throw new TrackerError("VALIDATION", `Unsupported export format: ${String(format)}`);
  }
  const { issues } = tracker.list({
    ...(options.query !== undefined ? { query: options.query } : {}),
    sort: "id",
    order: "asc",
  });

  if (format === "json") {
    return `${JSON.stringify({ schema_version: 1, issues })}\n`;
  }
  if (format === "jsonl") {
    if (issues.length === 0) return "";
    return `${issues.map((issue) => JSON.stringify(issue)).join("\n")}\n`;
  }

  const lines = [CSV_HEADERS.join(",")];
  for (const issue of issues) {
    lines.push(
      [
        issue.id,
        issue.title,
        issue.status,
        issue.priority,
        issue.assignee ?? "",
        issue.labels.join(";"),
        issue.blocked_by.join(";"),
        issue.created_at,
        issue.updated_at,
        issue.closed_at ?? "",
        issue.body,
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

function parseRawRecords(text, format) {
  if (typeof text !== "string") {
    throw new TrackerError("IMPORT_ERROR", "Import payload must be a string");
  }
  if (format === "json") {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new TrackerError("IMPORT_ERROR", "Invalid JSON payload");
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.issues)) {
      return parsed.issues;
    }
    throw new TrackerError("IMPORT_ERROR", "JSON import must contain an issues array");
  }

  if (format === "jsonl") {
    const out = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) continue;
      let item;
      try {
        item = JSON.parse(trimmed);
      } catch {
        throw new TrackerError("IMPORT_ERROR", "Invalid JSONL line");
      }
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw new TrackerError("IMPORT_ERROR", "Each JSONL record must be an object");
      }
      out.push(item);
    }
    return out;
  }

  if (format === "csv") {
    const rows = parseCsvRows(text);
    if (rows.length === 0) {
      throw new TrackerError("IMPORT_ERROR", "CSV payload is empty");
    }
    const header = rows[0];
    if (
      header.length !== CSV_HEADERS.length ||
      header.some((col, idx) => col.trim() !== CSV_HEADERS[idx])
    ) {
      throw new TrackerError("IMPORT_ERROR", "Invalid CSV header");
    }
    const records = [];
    for (let r = 1; r < rows.length; r += 1) {
      const cols = rows[r];
      if (cols.length === 1 && cols[0] === "") continue;
      if (cols.length !== CSV_HEADERS.length) {
        throw new TrackerError("IMPORT_ERROR", `CSV row ${r + 1} has ${cols.length} columns`);
      }
      const [
        idStr,
        title,
        status,
        priority,
        assignee,
        labelsStr,
        blockedStr,
        created_at,
        updated_at,
        closed_at,
        body,
      ] = cols;
      let id;
      if (idStr.trim().length > 0) {
        if (!/^[1-9]\d*$/.test(idStr.trim())) {
          throw new TrackerError("IMPORT_ERROR", `Invalid CSV id "${idStr}"`);
        }
        id = Number(idStr.trim());
      }
      const labels = labelsStr.trim().length === 0 ? [] : labelsStr.split(";");
      const blocked_by =
        blockedStr.trim().length === 0
          ? []
          : blockedStr.split(";").map((s) => {
              if (!/^[1-9]\d*$/.test(s.trim())) {
                throw new TrackerError("IMPORT_ERROR", `Invalid CSV blocked_by "${s}"`);
              }
              return Number(s.trim());
            });
      records.push({
        ...(id !== undefined ? { id } : {}),
        title,
        status: status || undefined,
        priority: priority || undefined,
        assignee: assignee.length === 0 ? null : assignee,
        labels,
        blocked_by,
        ...(created_at ? { created_at } : {}),
        ...(updated_at ? { updated_at } : {}),
        closed_at: closed_at.length === 0 ? null : closed_at,
        body,
      });
    }
    return records;
  }

  throw new TrackerError("IMPORT_ERROR", `Unsupported import format: ${String(format)}`);
}

function validateIsoOrDefault(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) {
    throw new TrackerError("IMPORT_ERROR", `Invalid timestamp: ${String(raw)}`);
  }
  return new Date(raw).toISOString();
}

function validateComments(rawComments) {
  if (rawComments === undefined) return [];
  if (!Array.isArray(rawComments)) {
    throw new TrackerError("IMPORT_ERROR", "comments must be an array");
  }
  return rawComments.map((c, idx) => {
    if (c === null || typeof c !== "object" || Array.isArray(c)) {
      throw new TrackerError("IMPORT_ERROR", "invalid comment entry");
    }
    if (typeof c.author !== "string" || c.author.trim().length === 0) {
      throw new TrackerError("IMPORT_ERROR", "comment author must be non-empty");
    }
    if (typeof c.body !== "string" || c.body.trim().length === 0) {
      throw new TrackerError("IMPORT_ERROR", "comment body must be non-empty");
    }
    const cid = c.id !== undefined ? c.id : idx + 1;
    if (!Number.isInteger(cid) || cid < 1) {
      throw new TrackerError("IMPORT_ERROR", "comment id must be a positive integer");
    }
    return {
      id: cid,
      author: c.author.trim(),
      body: c.body.trim(),
      created_at: validateIsoOrDefault(c.created_at, new Date(0).toISOString()),
    };
  });
}

export function importIssues(tracker, text, options = {}) {
  const format = options.format ?? "json";
  const mode = options.mode ?? "append";
  if (mode !== "append" && mode !== "replace") {
    throw new TrackerError("IMPORT_ERROR", `Unsupported import mode: ${String(mode)}`);
  }

  const rawRecords = parseRawRecords(text, format);
  const snap = tracker._snapshot();
  const nowIso = snap.nowIso();

  try {
    const validated = rawRecords.map((raw) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new TrackerError("IMPORT_ERROR", "Record must be an object");
      }
      const title = validateTitle(raw.title);
      const body = validateBody(raw.body);
      const status = validateStatus(raw.status);
      const priority = validatePriority(raw.priority);
      const labels = validateLabels(raw.labels);
      const assignee = validateAssignee(raw.assignee);
      const rawBlocked = raw.blocked_by ?? [];
      if (!Array.isArray(rawBlocked) || !rawBlocked.every((n) => Number.isInteger(n) && n >= 1)) {
        throw new TrackerError("IMPORT_ERROR", "blocked_by must be an array of positive integers");
      }
      const created_at = validateIsoOrDefault(raw.created_at, nowIso);
      const updated_at = validateIsoOrDefault(raw.updated_at, created_at);
      const closed_at =
        status === "closed" ? validateIsoOrDefault(raw.closed_at, updated_at) : null;
      const comments = validateComments(raw.comments);
      const sourceId = raw.id;
      if (sourceId !== undefined && (!Number.isInteger(sourceId) || sourceId < 1)) {
        throw new TrackerError("IMPORT_ERROR", `Invalid source id: ${String(sourceId)}`);
      }
      return {
        sourceId,
        title,
        body,
        status,
        priority,
        labels,
        assignee,
        rawBlocked,
        created_at,
        updated_at,
        closed_at,
        comments,
      };
    });

    const nextMap = mode === "replace" ? new Map() : new Map(snap.issues);
    let nextId = mode === "replace" ? 1 : snap.nextId;
    const importedIds = [];

    if (mode === "replace") {
      const seen = new Set();
      let maxId = 0;
      for (const rec of validated) {
        const id = rec.sourceId ?? nextId++;
        if (seen.has(id)) {
          throw new TrackerError("IMPORT_ERROR", `Duplicate issue id ${id} in replace import`);
        }
        seen.add(id);
        if (id > maxId) maxId = id;
        nextMap.set(id, {
          id,
          title: rec.title,
          body: rec.body,
          status: rec.status,
          priority: rec.priority,
          labels: rec.labels,
          assignee: rec.assignee,
          blocked_by: [...new Set(rec.rawBlocked)].sort((a, b) => a - b),
          created_at: rec.created_at,
          updated_at: rec.updated_at,
          closed_at: rec.closed_at,
          comments: rec.comments,
        });
        importedIds.push(id);
      }
      nextId = maxId + 1;
      for (const issue of nextMap.values()) {
        for (const dep of issue.blocked_by) {
          if (dep === issue.id || !nextMap.has(dep)) {
            throw new TrackerError("IMPORT_ERROR", `Invalid blocker ${dep} on issue ${issue.id}`);
          }
        }
      }
    } else {
      // append mode: assign new IDs and remap internal source IDs
      const idMap = new Map();
      const pending = [];
      for (const rec of validated) {
        const assignedId = nextId++;
        if (rec.sourceId !== undefined) {
          if (idMap.has(rec.sourceId)) {
            throw new TrackerError("IMPORT_ERROR", `Duplicate source id ${rec.sourceId} in batch`);
          }
          idMap.set(rec.sourceId, assignedId);
        }
        pending.push({ assignedId, rec });
        importedIds.push(assignedId);
      }
      for (const { assignedId, rec } of pending) {
        const remapped = [];
        for (const dep of rec.rawBlocked) {
          const target = idMap.has(dep) ? idMap.get(dep) : dep;
          if (target === assignedId) {
            throw new TrackerError("IMPORT_ERROR", `Issue ${assignedId} cannot block itself`);
          }
          if (!nextMap.has(target) && !pending.some((p) => p.assignedId === target)) {
            throw new TrackerError("IMPORT_ERROR", `Unknown blocker id ${dep}`);
          }
          remapped.push(target);
        }
        nextMap.set(assignedId, {
          id: assignedId,
          title: rec.title,
          body: rec.body,
          status: rec.status,
          priority: rec.priority,
          labels: rec.labels,
          assignee: rec.assignee,
          blocked_by: [...new Set(remapped)].sort((a, b) => a - b),
          created_at: rec.created_at,
          updated_at: rec.updated_at,
          closed_at: rec.closed_at,
          comments: rec.comments,
        });
      }
    }

    if (detectCycleInMap(nextMap)) {
      throw new TrackerError("IMPORT_ERROR", "Imported issues contain a dependency cycle");
    }

    tracker._commit(nextMap, nextId);
    return { imported: importedIds.length, ids: importedIds };
  } catch (err) {
    if (err instanceof TrackerError && err.code === "IMPORT_ERROR") {
      throw err;
    }
    throw new TrackerError("IMPORT_ERROR", err instanceof Error ? err.message : String(err));
  }
}
