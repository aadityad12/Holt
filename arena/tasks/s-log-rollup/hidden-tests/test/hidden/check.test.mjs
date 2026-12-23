import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { aggregateLogs, formatMarkdown } from "../../src/rollup.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("source files pass node --check", () => {
  for (const rel of ["src/rollup.mjs", "src/cli.mjs"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, rel)]);
  }
});

test("skips malformed lines without crashing and ignores blank lines", () => {
  const input = [
    "",
    "   ",
    "not json",
    "[]",
    JSON.stringify({ ts: "bad-date", service: "api", route: "/a", status: 200, duration_ms: 5 }),
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "",
      route: "/a",
      status: 200,
      duration_ms: 5,
    }),
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/a",
      status: 99,
      duration_ms: 5,
    }),
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/a",
      status: 200,
      duration_ms: -1,
    }),
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/a",
      status: 200,
      duration_ms: 5,
      bytes: 1.5,
    }),
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/ok",
      status: 200,
      duration_ms: 12,
    }),
  ].join("\r\n");

  const report = aggregateLogs(input);
  assert.equal(report.skipped_lines, 7);
  assert.equal(report.total_requests, 1);
  assert.equal(report.total_errors, 0);
  assert.equal(report.routes[0].total_bytes, 0);
});

test("filters inclusively by since, exclusively by until, and by service", () => {
  const lines = [
    { ts: "2026-01-01T10:00:00Z", service: "api", route: "/z", status: 200, duration_ms: 10 },
    {
      ts: "2026-01-01T10:05:00Z",
      service: "api",
      route: "/a",
      status: 503,
      duration_ms: 20,
      bytes: 50,
    },
    { ts: "2026-01-01T10:05:00Z", service: "worker", route: "/a", status: 500, duration_ms: 99 },
    { ts: "2026-01-01T10:10:00Z", service: "api", route: "/z", status: 200, duration_ms: 30 },
  ].map((row) => JSON.stringify(row));

  const report = aggregateLogs(lines.join("\n"), {
    since: "2026-01-01T10:00:00Z",
    until: "2026-01-01T10:10:00Z",
    service: "api",
  });

  assert.equal(report.skipped_lines, 0);
  assert.equal(report.total_requests, 2);
  assert.equal(report.total_errors, 1);
  assert.deepEqual(
    report.routes.map((r) => r.route),
    ["/a", "/z"],
  );
  assert.throws(() => aggregateLogs("", { since: "not-a-timestamp" }), RangeError);
  assert.throws(() => aggregateLogs("", { until: "not-a-timestamp" }), RangeError);
});

test("computes exact nearest-rank percentiles and rounded error rate", () => {
  const durations = [100, 10, 40, 20, 90, 30, 80, 50, 70, 60];
  const lines = durations.map((duration_ms, index) =>
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/items",
      status: index < 3 ? 502 : 200,
      duration_ms,
      bytes: 10,
    }),
  );
  // Add 11th request so error_rate = 3/11 = 0.2727
  lines.push(
    JSON.stringify({
      ts: "2026-01-01T00:00:00Z",
      service: "api",
      route: "/items",
      status: 404,
      duration_ms: 110,
      bytes: 5,
    }),
  );

  const report = aggregateLogs(lines.join("\n"));
  assert.equal(report.routes.length, 1);
  assert.deepEqual(report.routes[0], {
    route: "/items",
    count: 11,
    errors: 3,
    error_rate: 0.2727,
    p50_ms: 60,
    p95_ms: 110,
    p99_ms: 110,
    total_bytes: 105,
  });

  const md = formatMarkdown(aggregateLogs(""));
  assert.equal(
    md,
    "| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |\n" +
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n",
  );
});

test("CLI supports file input, stdin '-', markdown output, and error exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-rollup-cli-"));
  try {
    const logPath = join(dir, "req.jsonl");
    const content = [
      JSON.stringify({
        ts: "2026-02-01T00:00:00Z",
        service: "web",
        route: "/home",
        status: 200,
        duration_ms: 15,
        bytes: 512,
      }),
      JSON.stringify({
        ts: "2026-02-01T00:00:05Z",
        service: "web",
        route: "/home",
        status: 500,
        duration_ms: 45,
        bytes: 64,
      }),
    ].join("\n");
    writeFileSync(logPath, content);

    const jsonRun = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), logPath, "--service", "web"],
      { encoding: "utf8" },
    );
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const parsed = JSON.parse(jsonRun.stdout);
    assert.equal(parsed.total_requests, 2);
    assert.equal(parsed.total_errors, 1);

    const stdinRun = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "-", "--format", "markdown"],
      { input: content, encoding: "utf8" },
    );
    assert.equal(stdinRun.status, 0, stdinRun.stderr);
    assert.match(stdinRun.stdout, /\| \/home \| 2 \| 1 \| 50\.00% \| 15 \| 45 \| 45 \| 576 \|/);

    const badFormat = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), logPath, "--format", "csv"],
      { encoding: "utf8" },
    );
    assert.equal(badFormat.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
