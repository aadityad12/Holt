import {
  connectTerminalWs,
  httpJson,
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

const DEFAULT_RUNS = 20;
const DEFAULT_PROVIDER = "claude";
const DEFAULT_TIMEOUT_MS = 30_000;
const RESET_BYTES = Buffer.from("\u001bc", "utf8");

export interface StartBenchOptions {
  auth: BenchAuth;
  key: string;
  provider?: string;
  runs?: number;
  timeoutMs?: number;
}

export interface StartBenchResult {
  benchmark: "start";
  key: string;
  provider: string;
  runs: number;
  failures: number;
  stats: LatencyStats;
  markdownRow: string;
}

interface SessionResponseBody {
  session: { id: string };
}

async function measureOneStart(
  auth: BenchAuth,
  key: string,
  provider: string,
  timeoutMs: number,
): Promise<number> {
  const startedAtNs = process.hrtime.bigint();
  let sessionId: string | undefined;

  try {
    const created = await httpJson<SessionResponseBody>(auth, "POST", "/api/sessions", {
      key,
      provider,
    });
    sessionId = created.session.id;

    let sawHello = false;
    let resetOffset = 0;
    let firstOutputResolve!: (ms: number) => void;
    let firstOutputReject!: (error: Error) => void;
    const firstOutput = new Promise<number>((resolve, reject) => {
      firstOutputResolve = resolve;
      firstOutputReject = reject;
    });

    const conn = await connectTerminalWs(auth, sessionId, {
      timeoutMs,
      onText: (json) => {
        if (json["type"] === "hello") {
          sawHello = true;
        } else if (json["type"] === "error") {
          firstOutputReject(new Error(`terminal error: ${String(json["reason"] ?? "unknown")}`));
        }
      },
      onBinary: (chunk) => {
        if (!sawHello || chunk.length === 0) {
          return;
        }
        let startIdx = 0;
        // Strip the initial terminal reset sequence sent by SharedTerminal.join.
        while (
          resetOffset < RESET_BYTES.length &&
          startIdx < chunk.length &&
          chunk[startIdx] === RESET_BYTES[resetOffset]
        ) {
          resetOffset += 1;
          startIdx += 1;
        }
        if (startIdx < chunk.length) {
          firstOutputResolve(Number(process.hrtime.bigint() - startedAtNs) / 1e6);
        }
      },
    });

    try {
      const timer = setTimeout(() => {
        firstOutputReject(new Error(`timed out after ${timeoutMs}ms waiting for first PTY output`));
      }, timeoutMs);
      try {
        return await firstOutput;
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await conn.close();
    }
  } finally {
    if (sessionId !== undefined) {
      await httpJson(auth, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/stop`, {});
    }
  }
}

/**
 * Starts N sessions sequentially, measures time to first PTY output byte, and stops each cleanly.
 */
export async function runStart(options: StartBenchOptions): Promise<StartBenchResult> {
  const runs = options.runs ?? DEFAULT_RUNS;
  const provider = options.provider ?? DEFAULT_PROVIDER;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const samplesMs: number[] = [];
  let failures = 0;

  for (let i = 0; i < runs; i += 1) {
    try {
      const elapsedMs = await measureOneStart(options.auth, options.key, provider, timeoutMs);
      samplesMs.push(elapsedMs);
    } catch (error) {
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`start run ${i + 1}/${runs} failed: ${message}\n`);
    }
  }

  const stats = computeStats(samplesMs);
  const markdownRow = formatMarkdownRow("start", stats, failures);
  return {
    benchmark: "start",
    key: options.key,
    provider,
    runs,
    failures,
    stats,
    markdownRow,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(
    process.argv.slice(2),
    new Set(["key", "provider", "runs", "url", "timeout-ms"]),
  );
  const auth = loadBenchAuth(process.env, {
    ...(flags["url"] === undefined ? {} : { url: flags["url"] }),
  });
  const key = (flags["key"] ?? process.env["HOLT_KEY"] ?? "").trim();
  if (key === "") {
    throw new Error("--key <owner/repo#n> or HOLT_KEY environment variable is required");
  }
  const provider = (flags["provider"] ?? process.env["HOLT_PROVIDER"] ?? DEFAULT_PROVIDER).trim();
  const result = await runStart({
    auth,
    key,
    provider,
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
    process.stderr.write(`start benchmark failed: ${message}\n`);
    process.exit(1);
  });
}
