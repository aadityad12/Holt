/**
 * Local offline benchmarks for SQLite scale, chat streaming delta framing,
 * `agentctl changes`, and `usage_extract.py` active vs idle polling.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseFlags } from "./client.js";
import { computeStats, formatMarkdownRow } from "./stats.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const AGENTCTL_PATH = join(REPO_ROOT, "deploy/files/agentctl");
const USAGE_EXTRACT_PATH = join(REPO_ROOT, "deploy/agentctl/usage_extract.py");
const MIGRATIONS_DIR = join(REPO_ROOT, "server/migrations");

export interface LocalBenchResult {
  name: string;
  stats: ReturnType<typeof computeStats>;
  details: Record<string, number | string>;
  markdownRow: string;
}

export async function runSqliteScaleBench(
  options: {
    usageEvents?: number;
    auditRows?: number;
    iterations?: number;
  } = {},
): Promise<LocalBenchResult> {
  const usageEvents = options.usageEvents ?? 2_000;
  const auditRows = options.auditRows ?? 2_000;
  const iterations = options.iterations ?? 10;
  const script = `
import glob, json, os, sqlite3, tempfile, time

migrations_dir = ${JSON.stringify(MIGRATIONS_DIR)}
usage_n = ${usageEvents}
audit_n = ${auditRows}
iters = ${iterations}

with tempfile.TemporaryDirectory() as tmp:
    db_path = os.path.join(tmp, "bench.db")
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA cache_size = -32000")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA mmap_size = 67108864")
    for sql_file in sorted(glob.glob(os.path.join(migrations_dir, "*.sql"))):
        with open(sql_file, "r", encoding="utf-8") as fh:
            conn.executescript(fh.read())

    conn.executemany(
        "INSERT INTO audit (ts, actor, peer, action, target, result, detail, prev_hash, hash) "
        "VALUES (?, 'owner', '127.0.0.1', ?, 't', 'ok', '{}', ?, ?)",
        [
            ("2026-12-01T00:00:00Z", "session.start" if i % 5 == 0 else "usage.export", "0" * 64, f"{i:064x}")
            for i in range(audit_n)
        ],
    )
    base_ts = 1796083200000
    conn.executemany(
        "INSERT INTO usage_events (ts, provider, model, session_id, source, native_session_id, "
        "dedupe_id, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, "
        "cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests, "
        "cache_split_assumed, parser_version, app) "
        "VALUES (?, 'claude', 'claude-sonnet-4-6', NULL, 'box', 'nat', ?, 'standard', 500, 200, 0, 0, 100, 0, 0, 0, 1, NULL)",
        [(base_ts + (i % 30) * 86400000 + i, f"d{i}") for i in range(usage_n)],
    )
    conn.commit()

    samples = []
    for _ in range(iters):
        t0 = time.perf_counter()
        conn.execute(
            "SELECT id, action FROM audit WHERE action >= 'session.' AND action < 'session/' ORDER BY id DESC LIMIT 50"
        ).fetchall()
        conn.execute(
            "SELECT strftime('%Y-%m-%d', e.ts / 1000, 'unixepoch') AS day_utc, e.provider, e.model, "
            "SUM(e.input_tokens), SUM(e.output_tokens), COUNT(*) FROM usage_events e "
            "GROUP BY e.provider, e.model, day_utc"
        ).fetchall()
        samples.append((time.perf_counter() - t0) * 1000.0)
    conn.close()
    print(json.dumps({"samples": samples}))
`;
  const { stdout } = await execFileAsync("python3", ["-c", script], { timeout: 30_000 });
  const parsed = JSON.parse(stdout) as { samples: number[] };
  const stats = computeStats(parsed.samples);
  return {
    name: "sqlite-scale",
    stats,
    details: { usageEvents, auditRows, iterations },
    markdownRow: formatMarkdownRow("sqlite-scale", stats, 0),
  };
}

export function runChatStreamBench(
  options: {
    chunks?: number;
    chunkBytes?: number;
    iterations?: number;
  } = {},
): LocalBenchResult {
  const chunks = options.chunks ?? 200;
  const chunkBytes = options.chunkBytes ?? 256;
  const iterations = options.iterations ?? 20;
  const tokenChunk = "token ".repeat(Math.ceil(chunkBytes / 6)).slice(0, chunkBytes);
  const windowBytes = 1024;
  const samples: number[] = [];

  for (let iter = 0; iter < iterations; iter += 1) {
    const start = process.hrtime.bigint();
    let tail = "";
    let emitted = 0;
    for (let i = 0; i < chunks; i += 1) {
      const combined = tail + tokenChunk;
      const redacted = combined.replace(/sk-[A-Za-z0-9]{20,}/g, "[redacted]");
      emitted += redacted.length - tail.length;
      tail = combined.length > windowBytes ? combined.slice(-windowBytes) : combined;
    }
    if (emitted < 0) throw new Error("unreachable");
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  const stats = computeStats(samples);
  return {
    name: "chat-stream",
    stats,
    details: { chunks, chunkBytes, iterations },
    markdownRow: formatMarkdownRow("chat-stream", stats, 0),
  };
}

export async function runChangesBench(
  options: {
    trackedFiles?: number;
    dirtyFiles?: number;
    iterations?: number;
  } = {},
): Promise<LocalBenchResult> {
  const trackedFiles = options.trackedFiles ?? 100;
  const dirtyFiles = options.dirtyFiles ?? 3;
  const iterations = options.iterations ?? 5;
  const root = mkdtempSync(join(tmpdir(), "holt-bench-changes-"));
  try {
    const repo = join(root, "copy-bench-12345678");
    mkdirSync(repo);
    const git = (args: string[]) =>
      execFileAsync("git", ["-C", repo, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Bench",
          GIT_AUTHOR_EMAIL: "bench@example.com",
          GIT_COMMITTER_NAME: "Bench",
          GIT_COMMITTER_EMAIL: "bench@example.com",
        },
        timeout: 15_000,
      });
    await git(["init", "-q", "-b", "main"]);
    for (let i = 0; i < trackedFiles; i += 1) {
      writeFileSync(join(repo, `file-${i}.txt`), `line 1 of ${i}\nline 2\n`);
    }
    await git(["add", "."]);
    await git(["commit", "-qm", "base"]);
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    for (let i = 0; i < Math.min(dirtyFiles, trackedFiles); i += 1) {
      writeFileSync(join(repo, `file-${i}.txt`), `modified ${i}\nline 2\n`);
    }

    const script = `
import importlib.machinery, importlib.util, json, sys, time
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("agentctl_bench", ${JSON.stringify(AGENTCTL_PATH)})
spec = importlib.util.spec_from_loader("agentctl_bench", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
samples = []
for _ in range(${iterations}):
    t0 = time.perf_counter()
    with mod.inspection_directory(${JSON.stringify(root)}, ${JSON.stringify(repo)}) as (d, cfd, gfd, home):
        res = mod.inspect_changes(d, cfd, gfd, home, mod.run_command, "everything", None, False, None)
    assert res["state"] == "ok", res
    samples.append((time.perf_counter() - t0) * 1000.0)
print(json.dumps({"samples": samples, "files": len(res["files"])}))
`;
    const { stdout } = await execFileAsync("python3", ["-c", script], { timeout: 30_000 });
    const parsed = JSON.parse(stdout) as { samples: number[]; files: number };
    const stats = computeStats(parsed.samples);
    return {
      name: "changes-snapshot",
      stats,
      details: { trackedFiles, dirtyFiles, reportedFiles: parsed.files, iterations },
      markdownRow: formatMarkdownRow("changes-snapshot", stats, 0),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runUsageExtractBench(
  options: {
    lines?: number;
    idlePolls?: number;
  } = {},
): Promise<LocalBenchResult> {
  const lines = options.lines ?? 200;
  const idlePolls = options.idlePolls ?? 10;
  const script = `
import datetime, importlib.util, json, os, tempfile, time
spec = importlib.util.spec_from_file_location("usage_extract", ${JSON.stringify(USAGE_EXTRACT_PATH)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as tmp:
    tmux_dir = os.path.join(tmp, "tmux")
    state_dir = os.path.join(tmp, "state")
    claude_dir = os.path.join(tmp, "claude")
    codex_dir = os.path.join(tmp, "codex")
    gemini_dir = os.path.join(tmp, "gemini")
    for d in (tmux_dir, state_dir, claude_dir, codex_dir, gemini_dir):
        os.makedirs(d, mode=0o700)
    session_dir = "/tmp/bench-session"
    enc = mod._encode_claude_project_dir(session_dir)
    proj = os.path.join(claude_dir, enc)
    os.makedirs(proj, mode=0o700)
    started = time.time() - 10
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    with open(os.path.join(tmux_dir, ".meta-0a1b2c3d.json"), "w", encoding="utf-8") as fh:
        json.dump({"dir": session_dir, "started_at": started, "provider": "claude"}, fh)
    log_path = os.path.join(proj, "11111111-1111-1111-1111-111111111111.jsonl")
    with open(log_path, "w", encoding="utf-8") as fh:
        for i in range(${lines}):
            fh.write(json.dumps({
                "type": "assistant",
                "timestamp": now_iso,
                "message": {"id": f"msg_{i}", "model": "claude-sonnet-4-6", "usage": {"input_tokens": 100, "output_tokens": 50}},
            }) + "\\n")
    t0 = time.perf_counter()
    first = mod.read_session_usage(
        "0a1b2c3d", "", tmux_dir=tmux_dir, usage_state_dir=state_dir,
        claude_dir=claude_dir, hook_dir=os.path.join(tmp, "hooks"),
        codex_dir=codex_dir, gemini_dir=gemini_dir,
    )
    active_ms = (time.perf_counter() - t0) * 1000.0
    cursor = first["cursor"]
    idle_samples = []
    for _ in range(${idlePolls}):
        t1 = time.perf_counter()
        res = mod.read_session_usage(
            "0a1b2c3d", cursor, tmux_dir=tmux_dir, usage_state_dir=state_dir,
            claude_dir=claude_dir, hook_dir=os.path.join(tmp, "hooks"),
            codex_dir=codex_dir, gemini_dir=gemini_dir,
        )
        assert res["cursor"] == cursor and res["records"] == []
        idle_samples.append((time.perf_counter() - t1) * 1000.0)
    print(json.dumps({"activeMs": active_ms, "idleSamples": idle_samples, "records": len(first["records"])}))
`;
  const { stdout } = await execFileAsync("python3", ["-c", script], { timeout: 30_000 });
  const parsed = JSON.parse(stdout) as {
    activeMs: number;
    idleSamples: number[];
    records: number;
  };
  const stats = computeStats(parsed.idleSamples);
  return {
    name: "usage-extract-idle",
    stats,
    details: {
      lines,
      records: parsed.records,
      activeMs: Math.round(parsed.activeMs * 100) / 100,
      idlePolls,
    },
    markdownRow: formatMarkdownRow("usage-extract-idle", stats, 0),
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2), new Set(["only"]));
  const only = flags["only"];
  const results: LocalBenchResult[] = [];
  if (only === undefined || only === "sqlite") results.push(await runSqliteScaleBench());
  if (only === undefined || only === "stream") results.push(runChatStreamBench());
  if (only === undefined || only === "changes") results.push(await runChangesBench());
  if (only === undefined || only === "usage") results.push(await runUsageExtractBench());

  console.log(JSON.stringify(results, null, 2));
  console.log(
    "\n| Benchmark | N | p50 (ms) | p95 (ms) | p99 (ms) | min (ms) | max (ms) | Failures |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const entry of results) {
    console.log(entry.markdownRow);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
