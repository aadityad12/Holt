import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const ROLLUP_URL = pathToFileURL(join(ROOT, "src/rollup.mjs")).href;
const CLI_PATH = join(ROOT, "src/cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

let modPromise;
function loadRollup() {
  modPromise ??= import(ROLLUP_URL);
  return modPromise;
}

function rec(overrides = {}) {
  return JSON.stringify({
    ts: "2026-01-01T00:00:00Z",
    service: "api",
    route: "/ok",
    status: 200,
    duration_ms: 10,
    ...overrides,
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-rollup-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args, input) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
  });
}

test("aggregateLogs returns empty report for empty or whitespace-only input", async () => {
  const { aggregateLogs } = await loadRollup();
  const expected = { total_requests: 0, total_errors: 0, skipped_lines: 0, routes: [] };
  assert.deepEqual(aggregateLogs(""), expected);
  assert.deepEqual(aggregateLogs("  \n\t\r\n   "), expected);
});

test("aggregateLogs ignores blank lines and skips malformed JSON and non-object lines", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = ["", "   ", "not json", "[]", "null", "42", '"str"', rec()].join("\r\n");
  const report = aggregateLogs(input);
  assert.equal(report.skipped_lines, 5);
  assert.equal(report.total_requests, 1);
});

test("aggregateLogs skips records failing schema field validation", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ ts: "not-a-date" }),
    rec({ service: "" }),
    rec({ route: "" }),
    rec({ status: 99 }),
    rec({ status: 600 }),
    rec({ status: 200.5 }),
    rec({ duration_ms: -0.1 }),
    rec({ duration_ms: "10" }),
    rec({ bytes: -1 }),
    rec({ bytes: 1.5 }),
    rec({ bytes: "10" }),
    rec({ duration_ms: 0, status: 100, bytes: 0 }),
    rec({ duration_ms: 12.5, status: 599 }),
  ].join("\n");

  const report = aggregateLogs(input);
  assert.equal(report.skipped_lines, 11);
  assert.equal(report.total_requests, 2);
  assert.equal(report.total_errors, 1);
});

test("aggregateLogs treats status >= 500 as errors and 4xx as non-errors", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ status: 200 }),
    rec({ status: 404 }),
    rec({ status: 499 }),
    rec({ status: 500 }),
    rec({ status: 503 }),
  ].join("\n");

  const report = aggregateLogs(input);
  assert.equal(report.total_requests, 5);
  assert.equal(report.total_errors, 2);
  assert.equal(report.routes[0].errors, 2);
  assert.equal(report.routes[0].error_rate, 0.4);
});

test("aggregateLogs defaults omitted bytes to zero and sums bytes per route", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ route: "/a" }),
    rec({ route: "/a", bytes: 150 }),
    rec({ route: "/a", bytes: 50 }),
    rec({ route: "/b" }),
  ].join("\n");

  const report = aggregateLogs(input);
  assert.equal(report.routes[0].total_bytes, 200);
  assert.equal(report.routes[1].total_bytes, 0);
});

test("aggregateLogs computes distinct nearest-rank p50, p95, and p99 percentiles", async () => {
  const { aggregateLogs } = await loadRollup();
  const lines = [];
  for (let i = 100; i >= 1; i -= 1) {
    lines.push(rec({ route: "/fast", duration_ms: i }));
  }
  lines.push(rec({ route: "/single", duration_ms: 42 }));

  const report = aggregateLogs(lines.join("\n"));
  const fast = report.routes.find((r) => r.route === "/fast");
  const single = report.routes.find((r) => r.route === "/single");

  assert.equal(fast.p50_ms, 50);
  assert.equal(fast.p95_ms, 95);
  assert.equal(fast.p99_ms, 99);
  assert.equal(single.p50_ms, 42);
  assert.equal(single.p95_ms, 42);
  assert.equal(single.p99_ms, 42);
});

test("aggregateLogs rounds error_rate to 4 decimals and sorts routes in UTF-16 order", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ route: "/z", status: 500 }),
    rec({ route: "/z", status: 200 }),
    rec({ route: "/z", status: 200 }),
    rec({ route: "/B", status: 500 }),
    rec({ route: "/B", status: 500 }),
    rec({ route: "/B", status: 200 }),
    rec({ route: "/a", status: 200 }),
  ].join("\n");

  const report = aggregateLogs(input);
  assert.deepEqual(
    report.routes.map((r) => r.route),
    ["/B", "/a", "/z"],
  );
  assert.equal(report.routes[0].error_rate, 0.6667);
  assert.equal(report.routes[1].error_rate, 0);
  assert.equal(report.routes[2].error_rate, 0.3333);
});

test("aggregateLogs filters inclusively by since and exclusively by until across timezones", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ ts: "2026-01-01T09:59:59Z", route: "/before" }),
    rec({ ts: "2026-01-01T12:00:00+02:00", route: "/at-since" }),
    rec({ ts: "2026-01-01T10:05:00Z", route: "/mid" }),
    rec({ ts: "2026-01-01T10:10:00Z", route: "/at-until" }),
  ].join("\n");

  const report = aggregateLogs(input, {
    since: "2026-01-01T10:00:00Z",
    until: "2026-01-01T10:10:00Z",
  });
  assert.equal(report.skipped_lines, 0);
  assert.equal(report.total_requests, 2);
  assert.deepEqual(
    report.routes.map((r) => r.route),
    ["/at-since", "/mid"],
  );
});

test("aggregateLogs filters by exact service and throws RangeError on invalid timestamps", async () => {
  const { aggregateLogs } = await loadRollup();
  const input = [
    rec({ service: "api", route: "/a" }),
    rec({ service: "api-v2", route: "/b" }),
    rec({ service: "worker", route: "/c" }),
  ].join("\n");

  const report = aggregateLogs(input, { service: "api" });
  assert.equal(report.skipped_lines, 0);
  assert.deepEqual(
    report.routes.map((r) => r.route),
    ["/a"],
  );
  assert.throws(() => aggregateLogs("", { since: "not-a-timestamp" }), RangeError);
  assert.throws(() => aggregateLogs("", { until: "not-a-timestamp" }), RangeError);
});

test("formatMarkdown renders exact header-only table for empty reports", async () => {
  const { aggregateLogs, formatMarkdown } = await loadRollup();
  const md = formatMarkdown(aggregateLogs(""));
  assert.equal(
    md,
    "| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |\n" +
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n",
  );
});

test("formatMarkdown renders multi-route rows with exact columns and two-decimal percentages", async () => {
  const { aggregateLogs, formatMarkdown } = await loadRollup();
  const input = [
    rec({ route: "/a", status: 500, duration_ms: 10, bytes: 100 }),
    rec({ route: "/a", status: 200, duration_ms: 20, bytes: 50 }),
    rec({ route: "/a", status: 200, duration_ms: 30, bytes: 50 }),
    rec({ route: "/b", status: 200, duration_ms: 5, bytes: 0 }),
  ].join("\n");

  const md = formatMarkdown(aggregateLogs(input));
  assert.equal(
    md,
    "| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |\n" +
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n" +
      "| /a | 3 | 1 | 33.33% | 20 | 30 | 30 | 200 |\n" +
      "| /b | 1 | 0 | 0.00% | 5 | 5 | 5 | 0 |\n",
  );
});

test("CLI reads a file with filters and prints valid JSON with exit 0", () => {
  withTempDir((dir) => {
    const logPath = join(dir, "req.jsonl");
    writeFileSync(
      logPath,
      [
        rec({
          ts: "2026-02-01T00:00:00Z",
          service: "web",
          route: "/home",
          duration_ms: 15,
          bytes: 512,
        }),
        rec({
          ts: "2026-02-01T00:00:05Z",
          service: "web",
          route: "/home",
          status: 500,
          duration_ms: 45,
          bytes: 64,
        }),
        rec({ ts: "2026-02-01T00:00:10Z", service: "api", route: "/api", duration_ms: 5 }),
      ].join("\n"),
    );

    const res = runCli([logPath, "--service", "web", "--since", "2026-02-01T00:00:00Z"]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.endsWith("\n"));
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.total_requests, 2);
    assert.equal(parsed.total_errors, 1);
    assert.equal(parsed.routes[0].total_bytes, 576);
  });
});

test("CLI reads from stdin '-' and outputs Markdown with --format markdown", () => {
  const input = [
    rec({ route: "/items", status: 200, duration_ms: 20, bytes: 100 }),
    rec({ route: "/items", status: 502, duration_ms: 80, bytes: 200 }),
  ].join("\n");

  const res = runCli(["-", "--format", "markdown"], input);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    res.stdout,
    "| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |\n" +
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n" +
      "| /items | 2 | 1 | 50.00% | 20 | 80 | 80 | 300 |\n",
  );
});

test("CLI exits 2 on missing file, unreadable file, unknown flag, invalid format, or bad timestamp", () => {
  withTempDir((dir) => {
    const logPath = join(dir, "ok.jsonl");
    writeFileSync(logPath, `${rec()}\n`);

    // A command that always fails has not checked anything.
    assert.equal(runCli([logPath]).status, 0);
    assert.equal(runCli([]).status, 2);
    assert.equal(runCli([join(dir, "nope.jsonl")]).status, 2);
    assert.equal(runCli([logPath, "--bogus"]).status, 2);
    assert.equal(runCli([logPath, "--format", "csv"]).status, 2);
    assert.equal(runCli([logPath, "--since", "bad-date"]).status, 2);
    assert.equal(runCli([logPath, "--until", "bad-date"]).status, 2);
  });
});
