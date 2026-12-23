function parseTimestamp(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new RangeError(`Invalid ${label} timestamp`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid ${label} timestamp: ${value}`);
  }
  return ms;
}

function nearestRank(sorted, p) {
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function parseRecord(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (typeof obj.ts !== "string") return null;
  const tsMs = Date.parse(obj.ts);
  if (!Number.isFinite(tsMs)) return null;
  if (typeof obj.service !== "string" || obj.service.length === 0) return null;
  if (typeof obj.route !== "string" || obj.route.length === 0) return null;
  if (!Number.isInteger(obj.status) || obj.status < 100 || obj.status > 599) return null;
  if (
    typeof obj.duration_ms !== "number" ||
    !Number.isFinite(obj.duration_ms) ||
    obj.duration_ms < 0
  ) {
    return null;
  }
  let bytes = 0;
  if (obj.bytes !== undefined) {
    if (!Number.isInteger(obj.bytes) || obj.bytes < 0) return null;
    bytes = obj.bytes;
  }
  return {
    tsMs,
    service: obj.service,
    route: obj.route,
    status: obj.status,
    duration_ms: obj.duration_ms,
    bytes,
  };
}

export function aggregateLogs(jsonlText, options = {}) {
  const sinceMs = options.since !== undefined ? parseTimestamp(options.since, "since") : null;
  const untilMs = options.until !== undefined ? parseTimestamp(options.until, "until") : null;
  const serviceFilter = options.service;

  let skippedLines = 0;
  let totalRequests = 0;
  let totalErrors = 0;
  const byRoute = new Map();

  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    const record = parseRecord(trimmed);
    if (record === null) {
      skippedLines += 1;
      continue;
    }

    if (sinceMs !== null && record.tsMs < sinceMs) continue;
    if (untilMs !== null && record.tsMs >= untilMs) continue;
    if (serviceFilter !== undefined && record.service !== serviceFilter) continue;

    totalRequests += 1;
    const isError = record.status >= 500;
    if (isError) totalErrors += 1;

    let bucket = byRoute.get(record.route);
    if (bucket === undefined) {
      bucket = { durations: [], errors: 0, totalBytes: 0 };
      byRoute.set(record.route, bucket);
    }
    bucket.durations.push(record.duration_ms);
    if (isError) bucket.errors += 1;
    bucket.totalBytes += record.bytes;
  }

  const routes = [...byRoute.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([route, bucket]) => {
      bucket.durations.sort((a, b) => a - b);
      const count = bucket.durations.length;
      return {
        route,
        count,
        errors: bucket.errors,
        error_rate: Number((bucket.errors / count).toFixed(4)),
        p50_ms: nearestRank(bucket.durations, 50),
        p95_ms: nearestRank(bucket.durations, 95),
        p99_ms: nearestRank(bucket.durations, 99),
        total_bytes: bucket.totalBytes,
      };
    });

  return {
    total_requests: totalRequests,
    total_errors: totalErrors,
    skipped_lines: skippedLines,
    routes,
  };
}

export function formatMarkdown(report) {
  const lines = [
    "| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const row of report.routes) {
    const pct = `${(row.error_rate * 100).toFixed(2)}%`;
    lines.push(
      `| ${row.route} | ${row.count} | ${row.errors} | ${pct} | ${row.p50_ms} | ${row.p95_ms} | ${row.p99_ms} | ${row.total_bytes} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
