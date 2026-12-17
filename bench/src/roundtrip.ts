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

// eslint-disable-next-line no-control-regex
const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI_SEQUENCE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const TRAILING_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/;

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
  let closing = false;
  let fatalError: Error | undefined;
  let escapeCarry = "";
  const pending: PendingProbe[] = [];
  const samplesMs: number[] = [];
  let idleWaiter: (() => void) | undefined;
  let idleReject: ((error: Error) => void) | undefined;
  const abortController = new AbortController();

  const fail = (error: Error): void => {
    fatalError ??= error;
    abortController.abort();
    readyReject(error);
    idleReject?.(error);
  };

  const stripEscapeSequences = (chunk: Buffer): Buffer => {
    let text = escapeCarry + chunk.toString("utf8");
    escapeCarry = "";
    text = text.replace(OSC_SEQUENCE_RE, "").replace(CSI_SEQUENCE_RE, "");
    const trailing = TRAILING_ESCAPE_RE.exec(text);
    if (trailing !== null && trailing[0].length < 4096) {
      escapeCarry = trailing[0];
      text = text.slice(0, trailing.index);
    }
    return Buffer.from(text, "utf8");
  };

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
        fail(new Error(`terminal error: ${String(json["reason"] ?? "unknown")}`));
      }
    },
    onBinary: (chunk) => {
      if (!streamReady) {
        return;
      }
      const receivedAtNs = process.hrtime.bigint();
      const stripped = stripEscapeSequences(chunk);
      for (const b of stripped) {
        if (pending.length === 0) {
          break;
        }
        const head = pending[0]!;
        if (b !== head.byte) {
          continue;
        }
        pending.shift();
        if (head.measured) {
          samplesMs.push(Number(receivedAtNs - head.sentAtNs) / 1e6);
        }
      }
      if (pending.length === 0) {
        idleWaiter?.();
      }
    },
    onClose: (code, reason) => {
      if (!closing) {
        fail(
          new Error(`WebSocket closed unexpectedly (code ${code}${reason ? `: ${reason}` : ""})`),
        );
      }
    },
    onError: (error) => {
      if (!closing) {
        fail(error);
      }
    },
  });

  try {
    const readyTimer = setTimeout(() => {
      fail(new Error("timed out waiting for terminal ready handshake"));
    }, timeoutMs);
    try {
      await ready;
    } finally {
      clearTimeout(readyTimer);
    }

    const total = warmup + samples;
    for (let i = 0; i < total; i += 1) {
      if (fatalError !== undefined) {
        throw fatalError;
      }
      const byte = PROBE_ALPHABET[i % PROBE_ALPHABET.length]!;
      pending.push({
        byte,
        sentAtNs: process.hrtime.bigint(),
        measured: i >= warmup,
      });
      conn.sendBinary(Buffer.from([byte]));
      if (intervalMs > 0 && i + 1 < total) {
        await sleep(intervalMs, undefined, { signal: abortController.signal }).catch(
          () => undefined,
        );
      }
    }

    if (fatalError !== undefined) {
      throw fatalError;
    }
    if (pending.length > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          idleWaiter = undefined;
          idleReject = undefined;
          resolve();
        }, timeoutMs);
        idleWaiter = () => {
          clearTimeout(timer);
          idleWaiter = undefined;
          idleReject = undefined;
          resolve();
        };
        idleReject = (error) => {
          clearTimeout(timer);
          idleWaiter = undefined;
          idleReject = undefined;
          reject(error);
        };
      });
    }
  } finally {
    closing = true;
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
  if (result.lost > 0) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`roundtrip benchmark failed: ${message}\n`);
    process.exit(1);
  });
}
