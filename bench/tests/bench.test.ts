import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBenchAuth, parseFlags } from "../src/client.js";
import {
  runChangesBench,
  runChatStreamBench,
  runSqliteScaleBench,
  runUsageExtractBench,
} from "../src/local.js";
import { runReconnect } from "../src/reconnect.js";
import { runRoundtrip } from "../src/roundtrip.js";
import { runStart } from "../src/start.js";
import { computeStats, formatMarkdownRow } from "../src/stats.js";

const BENCH_DIR = fileURLToPath(new URL("..", import.meta.url));
const TEST_COOKIE_SECRET = "bench_secret_cookie_value_987654321";
const TEST_COOKIE = `__Host-holt_session=${TEST_COOKIE_SECRET}`;
const RESET_SEQUENCE = Buffer.from("\u001bc", "utf8");

interface MockServerOptions {
  ringBytes?: Buffer;
  wrapped?: boolean;
  startBanner?: Buffer;
  requireAuth?: boolean;
  rejectWithStatus?: number;
  stopStatus?: number;
  dropWsAfterHello?: boolean;
  onPtyBinary?: (ws: WebSocket, buf: Buffer) => void;
}

interface MockServer {
  url: string;
  sessionIds: string[];
  activeSessions: Set<string>;
  close: () => Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startMockServer(options: MockServerOptions = {}): Promise<MockServer> {
  const sessionIds: string[] = [];
  const activeSessions = new Set<string>();
  const ringBySession = new Map<string, Buffer>();
  const fixedRing = options.ringBytes ?? Buffer.alloc(0);
  const startBanner = options.startBanner ?? Buffer.from("agent ready\r\n");

  const checkAuth = (req: IncomingMessage, origin: string): boolean => {
    if (options.requireAuth === false) return true;
    return req.headers.cookie === TEST_COOKIE && req.headers.origin === origin;
  };

  let origin = "";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (options.rejectWithStatus !== undefined) {
      res.writeHead(options.rejectWithStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rejected" }));
      return;
    }
    if (!checkAuth(req, origin)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/sessions") {
      const id = `holt-${(sessionIds.length + 1).toString(16).padStart(8, "0")}`;
      sessionIds.push(id);
      activeSessions.add(id);
      ringBySession.set(id, Buffer.alloc(0));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ session: { id } }));
      return;
    }
    const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(req.url ?? "");
    if (req.method === "POST" && stopMatch) {
      if (options.stopStatus !== undefined) {
        res.writeHead(options.stopStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "stop_failed" }));
        return;
      }
      const id = decodeURIComponent(stopMatch[1]!);
      activeSessions.delete(id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session: { id, status: "ended" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (options.rejectWithStatus !== undefined) {
      socket.write(`HTTP/1.1 ${options.rejectWithStatus} Rejected\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (!checkAuth(req, origin)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const match = /^\/ws\/terminal\/([^/?]+)/.exec(req.url ?? "");
    const sessionId = match?.[1] ?? "holt-00000001";
    const isCreatedSession = ringBySession.has(sessionId);
    const replay = isCreatedSession ? Buffer.alloc(0) : fixedRing;
    const seq = options.wrapped ? replay.length + 1024 : replay.length;

    ws.send(
      JSON.stringify({
        type: "hello",
        cols: 80,
        rows: 24,
        controller: true,
        seq,
        wrapped: options.wrapped === true,
      }),
    );
    ws.send(RESET_SEQUENCE, { binary: true });

    if (options.dropWsAfterHello) {
      setImmediate(() => {
        ws.close(1011, "unexpected_drop");
      });
      return;
    }

    const frameSize = 64 * 1024;
    for (let offset = 0; offset < replay.length; offset += frameSize) {
      ws.send(replay.subarray(offset, offset + frameSize), { binary: true });
    }

    if (isCreatedSession) {
      const timer = setTimeout(() => {
        if (ws.readyState === ws.OPEN) {
          ws.send(startBanner, { binary: true });
        }
      }, 2);
      ws.once("close", () => clearTimeout(timer));
    }

    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (isBinary) {
        if (options.onPtyBinary !== undefined) {
          options.onPtyBinary(ws, buf);
        } else {
          // Fake PTY in raw mode: echoes every byte immediately.
          ws.send(buf, { binary: true });
        }
        return;
      }
      try {
        const msg = JSON.parse(buf.toString("utf8")) as { type?: string };
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
        }
      } catch {
        // Ignore invalid JSON in test mock.
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  origin = url;

  const close = async () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return { url, sessionIds, activeSessions, close };
}

function runCli(
  scriptRel: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(BENCH_DIR, "node_modules/tsx/dist/cli.mjs"), join(BENCH_DIR, scriptRel), ...args],
      { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

describe("stats and CLI config helpers", () => {
  it("computes percentiles, min, max, mean, and formats markdown rows", () => {
    expect(computeStats([])).toEqual({
      count: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
    });

    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    const stats = computeStats(samples);
    expect(stats).toEqual({
      count: 100,
      minMs: 1,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
      meanMs: 50.5,
    });
    expect(formatMarkdownRow("roundtrip", stats, 0)).toBe(
      "| roundtrip | 100 | 50.00 | 95.00 | 99.00 | 1.00 | 100.00 | 0 |",
    );
  });

  it("rejects --cookie flag, skips bare -- separator, and never stores cookie as an enumerable property on BenchAuth", () => {
    expect(() => parseFlags(["--cookie", "secret"], new Set(["session"]))).toThrow(/HOLT_COOKIE/);
    expect(parseFlags(["--", "--runs", "5"], new Set(["runs"]))).toEqual({ runs: "5" });
    expect(parseFlags(["--runs", "5"], new Set(["runs"]))).toEqual({ runs: "5" });
    const auth = loadBenchAuth({
      HOLT_URL: "https://holt.example.ts.net/",
      HOLT_COOKIE: TEST_COOKIE,
    });
    expect(auth).toEqual({
      baseUrl: "https://holt.example.ts.net",
      origin: "https://holt.example.ts.net",
    });
    expect(JSON.stringify(auth)).not.toContain(TEST_COOKIE_SECRET);
  });
});

describe("bench end-to-end against mock server with fake PTY", () => {
  it("measures roundtrip latency with zero lost bytes", async () => {
    const mock = await startMockServer();
    const auth = loadBenchAuth({ HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE });
    const result = await runRoundtrip({
      auth,
      sessionId: "holt-deadbeef",
      warmup: 10,
      samples: 50,
      intervalMs: 1,
      timeoutMs: 2000,
    });

    expect(result.lost).toBe(0);
    expect(result.stats.count).toBe(50);
    expect(result.stats.minMs).toBeGreaterThan(0);
    expect(result.stats.minMs).toBeLessThanOrEqual(result.stats.p50Ms);
    expect(result.stats.p50Ms).toBeLessThanOrEqual(result.stats.p95Ms);
    expect(result.stats.p95Ms).toBeLessThanOrEqual(result.stats.p99Ms);
    expect(result.stats.p99Ms).toBeLessThanOrEqual(result.stats.maxMs);
    expect(result.markdownRow).toMatch(/^\| roundtrip \| 50 \|/);
  });

  it("measures start latency sequentially and stops every session cleanly", async () => {
    const mock = await startMockServer();
    const auth = loadBenchAuth({ HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE });
    const result = await runStart({
      auth,
      key: "owner/repo#7",
      provider: "claude",
      runs: 5,
      timeoutMs: 3000,
    });

    expect(result.failures).toBe(0);
    expect(result.stats.count).toBe(5);
    expect(result.stats.p50Ms).toBeGreaterThan(0);
    expect(result.stats.p95Ms).toBeGreaterThanOrEqual(result.stats.p50Ms);
    expect(mock.sessionIds).toHaveLength(5);
    expect(mock.activeSessions.size).toBe(0);
  });

  it("measures reconnect replay latency for both unwrapped and wrapped ring buffers", async () => {
    const payload = Buffer.alloc(150 * 1024, 0x61); // 150 KiB -> multiple 64 KiB frames
    const unwrappedMock = await startMockServer({ ringBytes: payload, wrapped: false });
    const unwrappedAuth = loadBenchAuth({ HOLT_URL: unwrappedMock.url, HOLT_COOKIE: TEST_COOKIE });
    const unwrapped = await runReconnect({
      auth: unwrappedAuth,
      sessionId: "holt-11112222",
      runs: 6,
      timeoutMs: 3000,
    });
    expect(unwrapped.failures).toBe(0);
    expect(unwrapped.stats.count).toBe(6);
    expect(unwrapped.replayBytes).toBe(payload.length);

    const wrappedMock = await startMockServer({ ringBytes: payload, wrapped: true });
    const wrappedAuth = loadBenchAuth({ HOLT_URL: wrappedMock.url, HOLT_COOKIE: TEST_COOKIE });
    const wrapped = await runReconnect({
      auth: wrappedAuth,
      sessionId: "holt-33334444",
      runs: 6,
      timeoutMs: 3000,
    });
    expect(wrapped.failures).toBe(0);
    expect(wrapped.stats.count).toBe(6);
    expect(wrapped.replayBytes).toBe(payload.length);
  });

  it("never leaks HOLT_COOKIE in stdout, stderr, or errors on success or failure", async () => {
    const okMock = await startMockServer({ ringBytes: Buffer.from("hello\r\n") });
    const okOut = await runCli(
      "src/roundtrip.ts",
      ["--session", "holt-12345678", "--warmup", "2", "--samples", "5", "--interval-ms", "0"],
      { HOLT_URL: okMock.url, HOLT_COOKIE: TEST_COOKIE },
    );
    expect(okOut.code).toBe(0);
    expect(okOut.stdout).not.toContain(TEST_COOKIE_SECRET);
    expect(okOut.stderr).not.toContain(TEST_COOKIE_SECRET);

    const errMock = await startMockServer({ rejectWithStatus: 403 });
    const errRoundtrip = await runCli("src/roundtrip.ts", ["--session", "holt-12345678"], {
      HOLT_URL: errMock.url,
      HOLT_COOKIE: TEST_COOKIE,
    });
    expect(errRoundtrip.code).toBe(1);
    expect(errRoundtrip.stdout).not.toContain(TEST_COOKIE_SECRET);
    expect(errRoundtrip.stderr).not.toContain(TEST_COOKIE_SECRET);

    const errStart = await runCli("src/start.ts", ["--key", "owner/repo#7", "--runs", "1"], {
      HOLT_URL: errMock.url,
      HOLT_COOKIE: TEST_COOKIE,
    });
    expect(errStart.code).toBe(1);
    expect(errStart.stdout).not.toContain(TEST_COOKIE_SECRET);
    expect(errStart.stderr).not.toContain(TEST_COOKIE_SECRET);

    const errReconnect = await runCli(
      "src/reconnect.ts",
      ["--session", "holt-12345678", "--runs", "1"],
      { HOLT_URL: errMock.url, HOLT_COOKIE: TEST_COOKIE },
    );
    expect(errReconnect.code).toBe(1);
    expect(errReconnect.stdout).not.toContain(TEST_COOKIE_SECRET);
    expect(errReconnect.stderr).not.toContain(TEST_COOKIE_SECRET);
  });

  it("strips CSI/OSC escape sequences and matches roundtrip probes strictly in FIFO order", async () => {
    let seen = 0;
    const mock = await startMockServer({
      onPtyBinary: (ws, buf) => {
        seen += 1;
        // Inject CSI & OSC sequences containing probe alphabet letters (A, B, C, m, 0, 1)
        // plus an out-of-order stray probe byte ("B" when pending[0] is "A").
        if (seen === 1) {
          ws.send(Buffer.from("\u001b[31m\u001b]0;ABCm01\u0007"), { binary: true });
          ws.send(Buffer.from("\u001b]2;BC\u001b\\"), { binary: true });
          // Out-of-order "B" while pending[0] is "A" must be ignored, not matched out of order.
          ws.send(Buffer.from("B"), { binary: true });
          // Split CSI across two chunks around the real echo of "A".
          ws.send(Buffer.from("\u001b[38;5;"), { binary: true });
          ws.send(Buffer.concat([Buffer.from("15m"), buf]), { binary: true });
          return;
        }
        ws.send(Buffer.concat([Buffer.from("\u001b[1;2H"), buf, Buffer.from("\u001b[0m")]), {
          binary: true,
        });
      },
    });
    const auth = loadBenchAuth({ HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE });
    const result = await runRoundtrip({
      auth,
      sessionId: "holt-deadbeef",
      warmup: 0,
      samples: 5,
      intervalMs: 1,
      timeoutMs: 2000,
    });

    expect(result.lost).toBe(0);
    expect(result.stats.count).toBe(5);
  });

  it("sets non-zero exit code when roundtrip loses probes", async () => {
    const mock = await startMockServer({
      onPtyBinary: () => {
        // Drop all echoed probes.
      },
    });
    const out = await runCli(
      "src/roundtrip.ts",
      [
        "--",
        "--session",
        "holt-12345678",
        "--warmup",
        "0",
        "--samples",
        "2",
        "--interval-ms",
        "0",
        "--timeout-ms",
        "100",
      ],
      { HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE },
    );
    expect(out.code).toBe(1);
    const parsed = JSON.parse(out.stdout.split("\n\n|")[0]!) as { lost: number };
    expect(parsed.lost).toBe(2);
  });

  it("fails fast on unexpected WebSocket close in roundtrip, start, and reconnect", async () => {
    const mock = await startMockServer({
      dropWsAfterHello: true,
      ringBytes: Buffer.alloc(1024, "x"),
    });
    const auth = loadBenchAuth({ HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE });

    const startedAt = Date.now();
    await expect(
      runRoundtrip({
        auth,
        sessionId: "holt-deadbeef",
        warmup: 1,
        samples: 3,
        intervalMs: 500,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/WebSocket closed unexpectedly/);

    const startRes = await runStart({
      auth,
      key: "owner/repo#7",
      runs: 1,
      timeoutMs: 10_000,
    });
    expect(startRes.failures).toBe(1);

    const reconnectRes = await runReconnect({
      auth,
      sessionId: "holt-deadbeef",
      runs: 1,
      timeoutMs: 10_000,
    });
    expect(reconnectRes.failures).toBe(1);

    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it("preserves primary error when stop fails in start and aborts remaining runs to avoid cascading 409s", async () => {
    const mock = await startMockServer({ dropWsAfterHello: true, stopStatus: 500 });
    const auth = loadBenchAuth({ HOLT_URL: mock.url, HOLT_COOKIE: TEST_COOKIE });
    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const result = await runStart({
        auth,
        key: "owner/repo#7",
        provider: "claude",
        runs: 4,
        timeoutMs: 5000,
      });
      const stderr = chunks.join("");
      expect(result.failures).toBe(1);
      expect(result.stats.count).toBe(0);
      // Loop aborted after run 1 failed to stop: never started runs 2..4.
      expect(mock.sessionIds).toHaveLength(1);
      // Primary WebSocket close error is preserved (not masked by stop's HTTP 500).
      expect(stderr).toContain("WebSocket closed unexpectedly");
      expect(stderr).toContain("failed to stop session");
      expect(stderr).toContain("aborting remaining start runs");
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe("local offline benchmarks", () => {
  it("runs sqlite-scale, chat-stream, changes-snapshot, and usage-extract benchmarks cleanly", async () => {
    const [sqlite, stream, changes, usage] = await Promise.all([
      runSqliteScaleBench({ usageEvents: 200, auditRows: 200, iterations: 3 }),
      Promise.resolve(runChatStreamBench({ chunks: 40, chunkBytes: 128, iterations: 3 })),
      runChangesBench({ trackedFiles: 20, dirtyFiles: 2, iterations: 2 }),
      runUsageExtractBench({ lines: 30, idlePolls: 3 }),
    ]);

    expect(sqlite.stats.count).toBe(3);
    expect(stream.stats.count).toBe(3);
    expect(changes.stats.count).toBe(2);
    expect(changes.details["reportedFiles"]).toBe(2);
    expect(usage.stats.count).toBe(3);
    expect(usage.details["records"]).toBe(30);
  }, 20_000);
});
