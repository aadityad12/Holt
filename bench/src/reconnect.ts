import {
  connectTerminalWs,
  isMainModule,
  loadBenchAuth,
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

const DEFAULT_RUNS = 50;
const DEFAULT_TIMEOUT_MS = 10_000;
const RESET_BYTES = Buffer.from("\u001bc", "utf8");

export interface ReconnectBenchOptions {
  auth: BenchAuth;
  sessionId: string;
  runs?: number;
  timeoutMs?: number;
}

export interface ReconnectBenchResult {
  benchmark: "reconnect";
  sessionId: string;
  runs: number;
  replayBytes: number;
  failures: number;
  stats: LatencyStats;
  markdownRow: string;
}

async function measureOneReconnect(
  auth: BenchAuth,
  sessionId: string,
  timeoutMs: number,
): Promise<{ elapsedMs: number; replayBytes: number }> {
  const startedAtNs = process.hrtime.bigint();
  let sawHello = false;
  let expectedSeq = 0;
  let wrapped = false;
  let resetOffset = 0;
  let replayBytes = 0;
  let resetAtNs: bigint | undefined;
  let lastBinaryAtNs: bigint | undefined;

  let doneResolve!: (value: { elapsedMs: number; replayBytes: number }) => void;
  let doneReject!: (error: Error) => void;
  const done = new Promise<{ elapsedMs: number; replayBytes: number }>((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });

  const maybeCompleteUnwrapped = (nowNs: bigint): void => {
    if (sawHello && !wrapped && resetOffset >= RESET_BYTES.length && replayBytes >= expectedSeq) {
      doneResolve({
        elapsedMs: Number(nowNs - startedAtNs) / 1e6,
        replayBytes,
      });
    }
  };

  let closing = false;
  const conn = await connectTerminalWs(auth, sessionId, {
    timeoutMs,
    onText: (json, activeConn) => {
      if (json["type"] === "hello") {
        sawHello = true;
        expectedSeq = typeof json["seq"] === "number" ? json["seq"] : 0;
        wrapped = json["wrapped"] === true;
        if (wrapped) {
          // For wrapped rings, exact replay length is ring_bytes rather than seq;
          // ping acts as an ordered stream fence after all queued replay frames.
          activeConn.sendControl({ type: "ping" });
        } else {
          maybeCompleteUnwrapped(lastBinaryAtNs ?? resetAtNs ?? process.hrtime.bigint());
        }
      } else if (json["type"] === "pong" && wrapped) {
        const endNs = lastBinaryAtNs ?? resetAtNs ?? process.hrtime.bigint();
        doneResolve({
          elapsedMs: Number(endNs - startedAtNs) / 1e6,
          replayBytes,
        });
      } else if (json["type"] === "error") {
        doneReject(new Error(`terminal error: ${String(json["reason"] ?? "unknown")}`));
      }
    },
    onBinary: (chunk) => {
      const nowNs = process.hrtime.bigint();
      let startIdx = 0;
      while (
        resetOffset < RESET_BYTES.length &&
        startIdx < chunk.length &&
        chunk[startIdx] === RESET_BYTES[resetOffset]
      ) {
        resetOffset += 1;
        startIdx += 1;
      }
      if (resetOffset >= RESET_BYTES.length && resetAtNs === undefined) {
        resetAtNs = nowNs;
      }
      const added = chunk.length - startIdx;
      if (added > 0) {
        replayBytes += added;
        lastBinaryAtNs = nowNs;
      }
      maybeCompleteUnwrapped(nowNs);
    },
    onClose: (code, reason) => {
      if (!closing) {
        doneReject(
          new Error(`WebSocket closed unexpectedly (code ${code}${reason ? `: ${reason}` : ""})`),
        );
      }
    },
    onError: (error) => {
      if (!closing) {
        doneReject(error);
      }
    },
  });

  try {
    const timer = setTimeout(() => {
      doneReject(new Error(`timed out after ${timeoutMs}ms waiting for replay`));
    }, timeoutMs);
    try {
      return await done;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    closing = true;
    await conn.close();
  }
}

/**
 * Connects, receives hello + ring replay, and closes a WebSocket N times sequentially.
 */
export async function runReconnect(options: ReconnectBenchOptions): Promise<ReconnectBenchResult> {
  const runs = options.runs ?? DEFAULT_RUNS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const samplesMs: number[] = [];
  let replayBytes = 0;
  let failures = 0;

  for (let i = 0; i < runs; i += 1) {
    try {
      const sample = await measureOneReconnect(options.auth, options.sessionId, timeoutMs);
      samplesMs.push(sample.elapsedMs);
      replayBytes = sample.replayBytes;
    } catch (error) {
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`reconnect run ${i + 1}/${runs} failed: ${message}\n`);
    }
  }

  const stats = computeStats(samplesMs);
  const markdownRow = formatMarkdownRow("reconnect", stats, failures);
  return {
    benchmark: "reconnect",
    sessionId: options.sessionId,
    runs,
    replayBytes,
    failures,
    stats,
    markdownRow,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(
    process.argv.slice(2),
    new Set(["session", "runs", "url", "timeout-ms"]),
  );
  const auth = loadBenchAuth(process.env, {
    ...(flags["url"] === undefined ? {} : { url: flags["url"] }),
  });
  const sessionId = (flags["session"] ?? process.env["HOLT_SESSION_ID"] ?? "").trim();
  if (sessionId === "") {
    throw new Error("--session <id> or HOLT_SESSION_ID environment variable is required");
  }
  const result = await runReconnect({
    auth,
    sessionId,
    runs: positiveIntFlag(flags["runs"], DEFAULT_RUNS, "runs"),
    timeoutMs: positiveIntFlag(flags["timeout-ms"], DEFAULT_TIMEOUT_MS, "timeout-ms"),
  });
  process.stdout.write(
    `${JSON.stringify(result, null, 2)}\n\n${MARKDOWN_TABLE_HEADER}\n${result.markdownRow}\n`,
  );
  if (result.failures > 0) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`reconnect benchmark failed: ${message}\n`);
    process.exit(1);
  });
}
