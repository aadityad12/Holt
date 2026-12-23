import assert from "node:assert/strict";
import test from "node:test";
import { aggregateLogs, formatMarkdown } from "../src/rollup.mjs";

test("aggregates simple request logs", () => {
  const input = [
    JSON.stringify({
      ts: "2026-01-01T00:00:01Z",
      service: "api",
      route: "/health",
      status: 200,
      duration_ms: 10,
      bytes: 120,
    }),
    JSON.stringify({
      ts: "2026-01-01T00:00:02Z",
      service: "api",
      route: "/health",
      status: 500,
      duration_ms: 50,
      bytes: 80,
    }),
  ].join("\n");

  const report = aggregateLogs(input);
  assert.equal(report.total_requests, 2);
  assert.equal(report.total_errors, 1);
  assert.equal(report.skipped_lines, 0);
  assert.deepEqual(report.routes, [
    {
      route: "/health",
      count: 2,
      errors: 1,
      error_rate: 0.5,
      p50_ms: 10,
      p95_ms: 50,
      p99_ms: 50,
      total_bytes: 200,
    },
  ]);
  assert.match(
    formatMarkdown(report),
    /\| \/health \| 2 \| 1 \| 50\.00% \| 10 \| 50 \| 50 \| 200 \|/,
  );
});
