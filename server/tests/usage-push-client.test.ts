/**
 * The laptop command (deploy/usage-push/holt_usage.py) against the real Holt
 * routes: pairing with a usage:push code, pushing fixture logs twice, and the
 * revoked session. The client runs with HOME in a temporary folder; it never
 * reads the real ~/.claude or ~/.codex.
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { revokeSession } from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { parsePriceCatalog } from "../src/usage/prices.js";
import { queryUsageSummary } from "../src/usage/store.js";
import { allowEveryone, createLogCapture, makeTempDir } from "./helpers.js";

const CLIENT = fileURLToPath(new URL("../../deploy/usage-push/holt_usage.py", import.meta.url));
const CANARY = "CANARY-DO-NOT-LEAK";
const run = promisify(execFile);
const catalog = parsePriceCatalog(`schema = 1
version = 1

[[model]]
provider = "claude"
id = "claude-fictional-5"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 3
output_per_mtok = 15
cache_read_per_mtok = 0
source = "https://example.invalid/prices"
checked = "2026-12-17"
`);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A Claude Code log and a Codex rollout whose text fields all hold the canary. */
function writeLogs(home: string, now: number): void {
  const project = join(home, ".claude", "projects", `-Users-owner-${CANARY}`);
  mkdirSync(project, { recursive: true });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const lines = [
    { type: "summary", summary: CANARY },
    ...[0, 1, 2].map((index) => ({
      type: "assistant",
      cwd: `/Users/owner/${CANARY}`,
      gitBranch: CANARY,
      sessionId,
      timestamp: iso(now - 3_600_000 + index * 1000),
      message: {
        id: `msg_${index}`,
        model: "claude-fictional-5",
        content: [{ type: "text", text: CANARY }],
        usage: { input_tokens: 10, output_tokens: 20 + index, cache_read_input_tokens: 5 },
      },
    })),
  ];
  writeFileSync(
    join(project, `${sessionId}.jsonl`),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  const day = new Date(now - 3_600_000);
  const codex = join(
    home,
    ".codex",
    "sessions",
    String(day.getUTCFullYear()),
    String(day.getUTCMonth() + 1).padStart(2, "0"),
    String(day.getUTCDate()).padStart(2, "0"),
  );
  mkdirSync(codex, { recursive: true });
  const rollout = "22222222-2222-4222-8222-222222222222";
  const events = [
    { type: "session_meta", payload: { id: rollout, cwd: `/${CANARY}`, instructions: CANARY } },
    { type: "turn_context", payload: { model: "gpt-fictional", cwd: `/${CANARY}` } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        },
        rate_limits: {
          primary: {
            used_percent: 12,
            window_minutes: 300,
            resets_at: Math.floor(now / 1000) + 3600,
          },
          plan_type: "pro",
          credits: { has_credits: true, balance: 3 },
        },
      },
    },
  ].map((event) => ({ timestamp: iso(now - 3_600_000), ...event }));
  writeFileSync(
    join(codex, `rollout-2026-12-20T10-00-00-${rollout}.jsonl`),
    events.map((event) => JSON.stringify(event)).join("\n") + "\n",
  );
}

async function startHolt(): Promise<{ app: HoltApp; db: Db; origin: string }> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const db = openDatabase(makeTempDir());
  migrate(db);
  const logger = createLogger("error", createLogCapture().stream);
  const audit = createAudit({ db, logger });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: origin, identity: allowEveryone, audit },
    usage: { db, catalog, audit },
  });
  await app.listen({ host: "127.0.0.1", port });
  stops.push(async () => {
    await app.close();
    db.close();
  });
  return { app, db, origin };
}

async function holt(home: string, ...args: string[]) {
  try {
    const { stdout, stderr } = await run("python3", ["-I", CLIENT, "usage", ...args], {
      env: { HOME: home, PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

/** Every row of every table, as one string. */
function everything(db: Db): string {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .pluck()
    .all() as string[];
  return JSON.stringify(tables.map((table) => db.prepare(`SELECT * FROM "${table}"`).all()));
}

describe("holt usage against Holt", () => {
  it("pairs, pushes the laptop's numbers once, and stops after a revoke", async () => {
    const { db, origin } = await startHolt();
    const home = makeTempDir();
    const now = Date.now();
    writeLogs(home, now);
    const audit = createAudit({ db, logger: createLogger("error", createLogCapture().stream) });

    // A full code does not pair the laptop, and stays usable for a browser.
    const full = formatPairingCode(createPairingCode(db, audit, "admin:test", {}).code);
    const refused = await holt(home, "pair", `${origin}/pair`, full);
    expect(refused.code).toBe(1);
    expect(db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
    expect(db.prepare("SELECT used_at FROM pairing_codes").pluck().get()).toBeNull();

    const code = formatPairingCode(
      createPairingCode(db, audit, "admin:test", {}, Date.now(), {
        scope: "usage:push",
        deviceLabel: "laptop",
      }).code,
    );
    const paired = await holt(home, "pair", `${origin}/pair`, code);
    expect(paired.code, paired.stderr).toBe(0);
    expect(db.prepare("SELECT device_label, scope FROM sessions").get()).toEqual({
      device_label: "laptop",
      scope: "usage:push",
    });

    const first = await holt(home, "push");
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain("5 inserted, 0 updated, 0 duplicate, 0 rejected");
    const rows = db
      .prepare("SELECT provider, source, session_id FROM usage_events ORDER BY provider")
      .all();
    expect(rows).toEqual([
      { provider: "claude", source: "laptop", session_id: null },
      { provider: "claude", source: "laptop", session_id: null },
      { provider: "claude", source: "laptop", session_id: null },
      { provider: "codex", source: "laptop", session_id: null },
    ]);
    expect(db.prepare("SELECT source, credits FROM limit_snapshots").all()).toEqual([
      { source: "laptop", credits: null },
    ]);
    const totals = queryUsageSummary(db, catalog).summary;
    expect(totals.output_tokens).toBe(20 + 21 + 22 + 50);
    expect(everything(db)).not.toContain(CANARY);

    // Again: nothing is sent. With the offsets forgotten, every record is a duplicate.
    expect((await holt(home, "push")).stdout).toBe("nothing new to send\n");
    writeFileSync(join(home, ".holt", "usage-state.json"), "{}\n", { mode: 0o600 });
    const replay = await holt(home, "push");
    expect(replay.stdout).toContain("0 inserted, 0 updated, 5 duplicate");
    expect(db.prepare("SELECT count(*) FROM usage_events").pluck().get()).toBe(4);

    const id = db.prepare("SELECT id FROM sessions").pluck().get() as number;
    expect(revokeSession(db, id, Date.now())).toBe(true);
    writeFileSync(join(home, ".holt", "usage-state.json"), "{}\n", { mode: 0o600 });
    const revoked = await holt(home, "push");
    expect(revoked.code).toBe(1);
    expect(revoked.stderr).toContain("device revoked, pair again");
    const ingests = db
      .prepare("SELECT detail FROM audit WHERE action = 'usage.ingest'")
      .pluck()
      .all() as string[];
    expect(ingests.map((detail) => JSON.parse(detail))).toEqual([
      { device_label: "laptop", inserted: 5, updated: 0, duplicate: 0, rejected: 0 },
      { device_label: "laptop", inserted: 0, updated: 0, duplicate: 5, rejected: 0 },
    ]);
  });
});
