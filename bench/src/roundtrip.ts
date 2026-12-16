import { setTimeout as sleep } from "node:timers/promises";
import {
  connectTerminalWs,
  isMainModule,
  loadBenchAuth,
  nonNegativeIntFlag,
  parseFlags,
  positiveIntFlag,
  type BenchAuth,
} from "./client.js";
import {
  computeStats,
  formatMarkdownRow,
  MARKDOWN_TABLE_HEADER,
  type LatencyStats,
} from "./stats.js";

const DEFAULT_WARMUP = 100;
const DEFAULT_SAMPLES = 1000;
const DEFAULT_INTERVAL_MS = 20;
const DEFAULT_TIMEOUT_MS = 5000;

const PROBE_ALPHABET = Buffer.from(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  "ascii",
);

export interface RoundtripOptions {
  auth: BenchAuth;
  sessionId: string;
  warmup?: number;
  samples?: number;
  intervalMs?: number;
  timeoutMs?: number;
}

export interface RoundtripResult {
  benchmark: "roundtrip";
  sessionId: string;
  warmup: number;
  samples: number;
  intervalMs: number;
  lost: number;
  stats: LatencyStats;
  markdownRow: string;
}

interface PendingProbe {
  byte: number;
  sentAtNs: bigint;
  measured: boolean;
}

/**
 * Measures terminal keystroke round-trip latency against a session running `stty raw -echo; cat`.
 */
export async function runRoundtrip(options: RoundtripOptions): Promise<RoundtripResult> {
  const warmup = options.warmup ?? DEFAULT_WARMUP;
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  let streamReady = false;
  const pending: PendingProbe[] = [];
  const samplesMs: number[] = [];
  let idleWaiter: (() => void) | undefined;

  const conn = await connectTerminalWs(options.auth, options.sessionId, {
    timeoutMs,
    onText: (json, activeConn) => {
      if (json["type"] === "hello") {
        // Fence behind hello + reset + any existing ring replay before sending probes.
        activeConn.sendControl({ type: "ping" });
      } else if (json["type"] === "pong" && !streamReady) {
        streamReady = true;
        readyResolve();
      } else if (json["type"] === "error") {
        readyReject(new Error(`terminal error: ${String(json["reason"] ?? "unknown")}`));
      }
    },
    onBinary: (chunk) => {
      if (!streamReady) {
        return;
      }
      const receivedAtNs = process.hrtime.bigint();
      for (const b of chunk) {
        const idx = pending.findIndex((entry) => entry.byte === b);
        if (idx === -1) {
          continue;
        }
        const entry = pending[idx]!;
        pending.splice(idx, 1);
        if (entry.measured) {
          samplesMs.push(Number(receivedAtNs - entry.sentAtNs) / 1e6);
        }
      }
      if (pending.length === 0) {
        idleWaiter?.();
      }
    },
  });

  try {
    const readyTimer = setTimeout(() => {
      readyReject(new Error("timed out waiting for terminal ready handshake"));
    }, timeoutMs);
    try {
      await ready;
    } finally {
      clearTimeout(readyTimer);
    }

    const total = warmup + samples;
    for (let i = 0; i < total; i += 1) {
      const byte = PROBE_ALPHABET[i % PROBE_ALPHABET.length]!;
      pending.push({
        byte,
        sentAtNs: process.hrtime.bigint(),
        measured: i >= warmup,
      });
      conn.sendBinary(Buffer.from([byte]));
      if (intervalMs > 0 && i + 1 < total) {
        await sleep(intervalMs);
      }
    }

    if (pending.length > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          idleWaiter = undefined;
          resolve();
        }, timeoutMs);
        idleWaiter = () => {
          clearTimeout(timer);
          idleWaiter = undefined;
          resolve();
        };
      });
    }
  } finally {
    await conn.close();
  }

  const lost = pending.filter((entry) => entry.measured).length;
  const stats = computeStats(samplesMs);
  const markdownRow = formatMarkdownRow("roundtrip", stats, lost);
  return {
    benchmark: "roundtrip",
    sessionId: options.sessionId,
    warmup,
    samples,
    intervalMs,
    lost,
    stats,
    markdownRow,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(
    process.argv.slice(2),
    new Set(["session", "url", "warmup", "samples", "interval-ms", "timeout-ms"]),
  );
  const auth = loadBenchAuth(process.env, {
    ...(flags["url"] === undefined ? {} : { url: flags["url"] }),
  });
  const sessionId = (flags["session"] ?? process.env["HOLT_SESSION_ID"] ?? "").trim();
  if (sessionId === "") {
    throw new Error("--session <id> or HOLT_SESSION_ID environment variable is required");
  }
  const result = await runRoundtrip({
    auth,
    sessionId,
    warmup: nonNegativeIntFlag(flags["warmup"], DEFAULT_WARMUP, "warmup"),
    samples: positiveIntFlag(flags["samples"], DEFAULT_SAMPLES, "samples"),
    intervalMs: nonNegativeIntFlag(flags["interval-ms"], DEFAULT_INTERVAL_MS, "interval-ms"),
    timeoutMs: positiveIntFlag(flags["timeout-ms"], DEFAULT_TIMEOUT_MS, "timeout-ms"),
  });
  process.stdout.write(
    `${JSON.stringify(result, null, 2)}\n\n${MARKDOWN_TABLE_HEADER}\n${result.markdownRow}\n`,
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`roundtrip benchmark failed: ${message}\n`);
    process.exit(1);
  });
}
