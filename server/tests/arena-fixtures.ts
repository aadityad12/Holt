/** What the Arena tests share: a service over a fresh database, tasks, setups and usage. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { errorEvidence, type NewEvidence } from "../src/arena/evidence.js";
import { ArenaService, type ArenaServiceOptions } from "../src/arena/match.js";
import {
  arenaRecipesDir,
  computeRecipeContentHash,
  type RecipeInput,
} from "../src/arena/recipes.js";
import type { ArenaRunRequest, ArenaRunResult, ArenaRunner } from "../src/arena/runner.js";
import { createAudit } from "../src/audit.js";
import { openDatabase, type Db } from "../src/db.js";
import { QuotaSaver } from "../src/limits/quota.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { parsePriceCatalog, type PriceCatalog } from "../src/usage/prices.js";
import { createLogCapture } from "./helpers.js";

export const HIDDEN_SENTINEL = "SECRET_HIDDEN_ASSERTION_MARKER_98765";
export const HIDDEN_TEST_FILENAME = "secret_hidden_check_xyz.test.mjs";

const TEST_PRICES_TOML = `
schema = 1
version = 1

[[model]]
provider = "claude"
id = "claude-sonnet-4-6"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 3.0
output_per_mtok = 15.0
cache_read_per_mtok = 0.3
cache_write_5m_per_mtok = 3.75
source = "https://example.invalid/claude"
checked = "2026-12-01"

[[model]]
provider = "codex"
id = "gpt-5.3-codex"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 2.0
output_per_mtok = 8.0
cache_read_per_mtok = 0.2
reasoning_per_mtok = 8.0
source = "https://example.invalid/codex"
checked = "2026-12-01"
`;

export const testCatalog: PriceCatalog = parsePriceCatalog(TEST_PRICES_TOML);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

export function makeTempDir(prefix = "holt-arena-match-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function createSampleTask(
  tasksDir: string,
  id = "s-demo",
  extraText = "v1",
  manifest: Record<string, unknown> = {},
): string {
  const taskDir = join(tasksDir, id);
  mkdirSync(join(taskDir, "starting-point"), { recursive: true });
  mkdirSync(join(taskDir, "hidden-tests", "test", "hidden"), { recursive: true });
  writeFileSync(
    join(taskDir, "task.json"),
    JSON.stringify({
      schema_version: 1,
      id,
      title: "Demo arena task",
      summary: "Build the demo.",
      tier: "S",
      kind: "bulk-implementation",
      time_limit_seconds: 120,
      hidden_tests: "hidden-tests",
      check_command: ["node", "--test", `test/hidden/${HIDDEN_TEST_FILENAME}`],
      ...manifest,
    }),
  );
  writeFileSync(join(taskDir, "instructions.md"), `# Demo task\nBuild it (${extraText}).\n`);
  writeFileSync(
    join(taskDir, "starting-point", "index.mjs"),
    `export const version = ${JSON.stringify(extraText)};\n`,
  );
  writeFileSync(
    join(taskDir, "hidden-tests", "test", "hidden", HIDDEN_TEST_FILENAME),
    `// ${HIDDEN_SENTINEL}\nimport assert from "node:assert/strict";\nassert.ok(true);\n`,
  );
  return taskDir;
}

export function insertUsageEvent(
  db: Db,
  params: {
    ts: number;
    provider: "claude" | "codex";
    model: string;
    sessionId: string | null;
    dedupeId: string;
    inputTokens?: number;
    outputTokens?: number;
  },
): void {
  db.prepare(
    "INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id, " +
      "service_tier, input_tokens, output_tokens) VALUES (?, ?, ?, ?, 'native', ?, 'standard', ?, ?)",
  ).run(
    params.ts,
    params.provider,
    params.model,
    params.sessionId,
    params.dedupeId,
    params.inputTokens ?? 1_000,
    params.outputTokens ?? 500,
  );
}

export function insertLimitSnapshot(
  db: Db,
  params: {
    observedAt: number;
    provider: "claude" | "codex";
    window: "5h" | "7d";
    usedPercent: number;
    resetsAt: number;
    source?: string;
  },
): void {
  const windowMinutes = params.window === "5h" ? 300 : 10_080;
  db.prepare(
    "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, resets_at, " +
      "window_minutes, reset_inferred) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
  ).run(
    params.observedAt,
    params.provider,
    params.source ?? (params.provider === "codex" ? "codex_log" : "manual"),
    params.window,
    params.usedPercent,
    params.resetsAt,
    windowMinutes,
  );
}

export function openHarness(
  options: Partial<
    Pick<ArenaServiceOptions, "kindOf" | "collectUsage" | "projectDir" | "readCommit" | "audit">
  > & {
    runner?: ArenaRunner;
    hasCapacity?: () => boolean;
    capacityPollMs?: number;
    now?: () => number;
    dataDir?: string;
    tasksDir?: string;
    db?: Db;
  } = {},
): {
  db: Db;
  dataDir: string;
  tasksDir: string;
  audit: NonNullable<typeof options.audit>;
  logger: ReturnType<typeof createLogger>;
  service: ArenaService;
  quota: QuotaSaver;
  catalog: typeof testCatalog;
} {
  const dataDir = options.dataDir ?? makeTempDir("holt-arena-data-");
  const tasksDir = options.tasksDir ?? makeTempDir("holt-arena-tasks-");
  const db = options.db ?? openDatabase(dataDir);
  if (options.db === undefined) {
    migrate(db);
  }
  const logger = createLogger("error", createLogCapture().stream);
  const audit = options.audit ?? createAudit({ db, logger });
  const now = options.now ?? Date.now;
  const quota = QuotaSaver.open({ db, audit, now, kindOf: () => undefined })!;
  const { kindOf, collectUsage, projectDir, readCommit } = options;
  const service = new ArenaService({
    db,
    dataDir,
    tasksDir,
    catalog: testCatalog,
    audit,
    quota,
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.hasCapacity === undefined ? {} : { hasCapacity: options.hasCapacity }),
    ...(options.capacityPollMs === undefined ? {} : { capacityPollMs: options.capacityPollMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(kindOf === undefined ? {} : { kindOf }),
    ...(collectUsage === undefined ? {} : { collectUsage }),
    ...(projectDir === undefined ? {} : { projectDir }),
    ...(readCommit === undefined ? {} : { readCommit }),
    logger,
  });
  return { db, dataDir, tasksDir, audit, logger, service, quota, catalog: testCatalog };
}

export function makeRecipe(overrides: Record<string, unknown> = {}) {
  return {
    name: "Baseline setup",
    tool: "codex",
    model: "gpt-5.3-codex",
    provider_account: "codex-main",
    prompt: "Solve the task cleanly.",
    ...overrides,
  };
}

/** Writes a setup as an earlier Holt stored it, past the rules for saving one now. */
export function storeRecipe(dataDir: string, id: string, spec: RecipeInput): void {
  const dir = join(arenaRecipesDir(dataDir), id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "v1.json"),
    JSON.stringify({
      schema_version: 1,
      id,
      version: 1,
      created_at: "2026-05-01T00:00:00.000Z",
      content_hash: computeRecipeContentHash(spec),
      ...spec,
    }),
    { mode: 0o600 },
  );
}

export const ACTOR = { actor: "owner:laptop", peer: "100.64.0.2" };

export function evidence(overrides: Partial<NewEvidence> = {}): NewEvidence {
  return { ...errorEvidence(""), error: null, diff: "+one\n", answer: "Done.", ...overrides };
}

export function finished(overrides: Partial<ArenaRunResult> = {}): ArenaRunResult {
  const at = new Date().toISOString();
  return {
    outcome: "finished",
    failure: null,
    startedAt: at,
    endedAt: at,
    durationMs: 0,
    questions: 0,
    refusals: 0,
    stops: 0,
    check: { passed: true, exitCode: 0, casesPassed: 0 },
    changes: null,
    evidence: null,
    ...overrides,
  };
}

export function runnerOf(
  run: (request: ArenaRunRequest, signal: AbortSignal) => ArenaRunResult | Promise<ArenaRunResult>,
  notReady: ArenaRunner["notReady"] = () => Promise.resolve(null),
): ArenaRunner {
  return {
    unavailable: () => null,
    notReady,
    run: (request, signal) => Promise.resolve(run(request, signal)),
  };
}

type Harness = ReturnType<typeof openHarness>;

export async function estimateOf(h: Harness, setups: string[], repeats = 1, task_id = "s-demo") {
  const request = { task_id, setups: setups.map((recipe_id) => ({ recipe_id })), repeats };
  const answer = await h.service.estimateMatch(request);
  if (!answer.ok) throw new Error(answer.message);
  return { request, estimate: answer.estimate };
}

/** Confirms what the estimate says and starts the match. */
export async function start(h: Harness, setups: string[], repeats = 1, task_id = "s-demo") {
  const { request, estimate } = await estimateOf(h, setups, repeats, task_id);
  const { estimate_hash } = estimate;
  const created = await h.service.createMatch({ ...request, estimate_hash }, ACTOR);
  if (!created.ok) throw new Error(created.message);
  return created.match.id;
}

/** Starts a match and returns it once it has ended. */
export async function play(h: Harness, setups: string[], repeats = 1, task_id = "s-demo") {
  const id = await start(h, setups, repeats, task_id);
  await h.service.waitForIdle();
  return h.service.getMatch(id)!;
}

export function auditOf(h: Harness, action: string) {
  return h.db.prepare("SELECT actor, target, detail FROM audit WHERE action = ?").all(action) as {
    actor: string;
    target: string;
    detail: string;
  }[];
}
