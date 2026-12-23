import { once } from "node:events";
import { parseDashboardJson } from "@holt/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createAudit } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import { parseConfig } from "../src/config.js";
import { openDatabase, type Db } from "../src/db.js";
import {
  armSlotForSequence,
  createExperiment,
  insertExperimentAssignment,
  recordExperimentSkip,
} from "../src/eval/experiments.js";
import { rebuildOutcomes } from "../src/eval/outcomes.js";
import { buildExperimentReport } from "../src/eval/report.js";
import { scoutEvaluationSnapshot } from "../src/eval/scout.js";
import { buildApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { loadProviders } from "../src/sessions/providers.js";
import { loadPriceCatalog } from "../src/usage/prices.js";
import { startFullApp } from "./boundaries/full-app.js";
import { ORIGIN } from "./dispatch-helpers.js";
import { allowEveryone, createLogCapture, makeTempDir } from "./helpers.js";
import { dashboard } from "./scout-helpers.js";

const logger = createLogger("error", createLogCapture().stream);
const catalog = loadPriceCatalog();
const CUT_TIME = "2026-12-22T00:00:00.000Z";
const STARTED = "2026-12-19T12:00:00.000Z";
const ENDED = "2026-12-19T12:05:00.000Z";

const PROVIDERS_CONFIG = {
  claude: {
    argv: ["claude"],
    prompt: "/contribute {key}",
    supports_read_only: true,
    read_only_args: ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"],
  },
  codex: {
    argv: ["codex"],
    prompt: "",
    supports_read_only: false,
    read_only_args: [],
  },
};

function makeChatModels(db: Db): ChatModelRegistry {
  const config = parseConfig(
    `public_origin = "${ORIGIN}"
[providers.claude]
argv = ["claude"]
prompt = "/contribute {key}"
supports_read_only = true
[providers.codex]
argv = ["codex"]
[providers.shell]
argv = ["echo", "hi"]
`,
    {},
  );
  return new ChatModelRegistry(db, loadProviders(config.providers));
}

function sessionId(n: number): string {
  return `holt-${n.toString(16).padStart(8, "0")}`;
}

function insertHistory(
  db: Db,
  id: string,
  key: string,
  opts: {
    tests?: "passed" | "failed" | "not_run" | "unknown";
    provider?: string;
    taskKind?: string;
    durationMinutes?: number;
  } = {},
): void {
  const durationMs = (opts.durationMinutes ?? 5) * 60_000;
  const ended = new Date(Date.parse(STARTED) + durationMs).toISOString();
  db.prepare(
    `
    INSERT INTO session_history (session_id, key, repo, mode, provider, started_at, ended_at,
      outcome_note, created_at, tests_result, task_kind)
    VALUES (?, ?, ?, 'draft', ?, ?, ?, 'Private briefing title notes', ?, ?, ?)
  `,
  ).run(
    id,
    key,
    key.slice(0, key.indexOf("#")),
    opts.provider ?? "claude",
    STARTED,
    ended,
    ended,
    opts.tests ?? "unknown",
    opts.taskKind ?? "docs",
  );
}

function insertUsage(
  db: Db,
  id: string,
  model: string,
  output: number,
  dedupe: string,
  provider = "claude",
): void {
  db.prepare(
    `
    INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id,
      input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens)
    VALUES (?, ?, ?, ?, 'synthetic', ?, 1000, ?, 0, 0)
  `,
  ).run(Date.parse(STARTED), provider, model, id, dedupe, output);
}

function makeScoutSnapshot(
  entries: { key: string; prNumber: number; status: "open" | "merged" | "closed" }[],
) {
  const result = parseDashboardJson(
    dashboard({ generated_at: "2026-12-20T00:00:00Z", inbox: [], in_flight: [] }),
  );
  if (!result.ok) throw new Error("bad dashboard fixture");
  const suggestions: Record<string, unknown> = {};
  const prs: Record<string, unknown>[] = [];
  for (const entry of entries) {
    const repo = entry.key.slice(0, entry.key.indexOf("#"));
    const url = `https://github.com/${repo}/pull/${entry.prNumber}`;
    suggestions[entry.key] = {
      pr_url: url,
      title: "Secret issue title",
      briefing: "Private notes",
    };
    prs.push({
      repo,
      number: entry.prNumber,
      url,
      status: entry.status,
      created_at: "2026-12-15T00:00:00Z",
      merged_at: entry.status === "merged" ? "2026-12-17T00:00:00Z" : null,
    });
  }
  return scoutEvaluationSnapshot(result.data, { suggestions, contributions: { prs } });
}

async function until(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 4000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("permuted blocks of 4 randomization", () => {
  it("assigns 20 and 20 over 40 assignments and reproduces the exact sequence from the seed", () => {
    const seed = 0x1234abcd;
    const seq1 = Array.from({ length: 40 }, (_, i) => armSlotForSequence(seed, i));
    const seq2 = Array.from({ length: 40 }, (_, i) => armSlotForSequence(seed, i));
    expect(seq1).toEqual(seq2);
    expect(seq1.filter((slot) => slot === 0)).toHaveLength(20);
    expect(seq1.filter((slot) => slot === 1)).toHaveLength(20);
    for (let block = 0; block < 10; block += 1) {
      const slice = seq1.slice(block * 4, block * 4 + 4);
      expect(slice.filter((slot) => slot === 0)).toHaveLength(2);
      expect(slice.filter((slot) => slot === 1)).toHaveLength(2);
    }
    const other = Array.from({ length: 40 }, (_, i) => armSlotForSequence(seed + 1, i));
    expect(other).not.toEqual(seq1);
  });
});

describe("experiment reports and sample-size verdicts", () => {
  let db: Db;

  beforeEach(() => {
    db = openDatabase(makeTempDir());
    migrate(db);
  });

  afterEach(() => db.close());

  function seedExperimentWithSamples(perArm: number, options?: { clearDifference?: boolean }) {
    const audit = createAudit({ db, logger });
    const created = createExperiment(
      db,
      {
        name: "Private Experiment Name Alpha",
        variable: "model",
        task_kind: "docs",
        arms: [
          { provider: "claude", model: "sonnet" },
          { provider: "claude", model: "opus" },
        ],
      },
      {
        chatModels: makeChatModels(db),
        audit,
        context: { actor: "owner:test" },
        seed: 4242,
      },
    );
    if (!created.ok) throw new Error(created.error);
    const exp = created.experiment;
    const scoutEntries: { key: string; prNumber: number; status: "open" | "merged" | "closed" }[] =
      [];
    let seq = 0;
    for (const [armIndex, arm] of exp.arms.entries()) {
      for (let i = 0; i < perArm; i += 1) {
        seq += 1;
        const id = sessionId(seq);
        const key = `secretorg/secretrepo#${seq}`;
        const passed =
          options?.clearDifference === true
            ? armIndex === 0
              ? i < Math.floor(perArm * 0.1)
              : i < Math.ceil(perArm * 0.9)
            : i % 2 === 0;
        insertHistory(db, id, key, {
          tests: passed ? "passed" : "failed",
          durationMinutes: 10,
        });
        insertUsage(
          db,
          id,
          armIndex === 0 ? "claude-sonnet-4-6" : "claude-opus-4-7",
          armIndex === 0 ? 1_000 : 1_000,
          `u-${seq}`,
        );
        insertExperimentAssignment(db, {
          sessionId: id,
          experimentId: exp.id,
          armId: arm.id,
          sequence: seq - 1,
          provider: arm.provider,
          model: arm.model,
          effort: null,
          assignedAt: STARTED,
        });
        scoutEntries.push({
          key,
          prNumber: 1000 + seq,
          status: i % 2 === 0 ? "merged" : "closed",
        });
      }
    }
    rebuildOutcomes(db, catalog, makeScoutSnapshot(scoutEntries));
    return exp;
  }

  it("reports 'too few to compare' for 9 sessions per arm even with a large difference", () => {
    const exp = seedExperimentWithSamples(9, { clearDifference: true });
    const report = buildExperimentReport(db, exp.id, catalog, { dataCutTime: CUT_TIME })!;
    expect(report).toContain("too few to compare");
    expect(report).not.toContain("difference found in this sample");
    expect(report).not.toMatch(/better arm|arm [ab] wins|arm [ab] is better/i);
    expect(report).not.toMatch(/significant|proves/i);
    // Sparse cells must not show percentages.
    const testsLine = report.split("\n").find((line) => line.startsWith("| Tests passed |"))!;
    expect(testsLine).not.toContain("%");
  });

  it("reports 'inconclusive' for 20 sessions per arm with intervals shown", () => {
    const exp = seedExperimentWithSamples(20, { clearDifference: true });
    const report = buildExperimentReport(db, exp.id, catalog, { dataCutTime: CUT_TIME })!;
    expect(report).toContain("inconclusive");
    expect(report).not.toContain("difference found in this sample");
    expect(report).not.toMatch(/significant|proves/i);
    const testsLine = report.split("\n").find((line) => line.startsWith("| Tests passed |"))!;
    expect(testsLine).toContain("95% interval");
  });

  it("reports 'difference found in this sample' at 30 per arm only for differing metrics and stays deterministic", () => {
    const exp = seedExperimentWithSamples(30, { clearDifference: true });
    const report1 = buildExperimentReport(db, exp.id, catalog, { dataCutTime: CUT_TIME })!;
    const report2 = buildExperimentReport(db, exp.id, catalog, { dataCutTime: CUT_TIME })!;
    expect(report1).toBe(report2);
    expect(report1).toContain(`version ${catalog.version}, sha256 ${catalog.hash}`);
    expect(report1).toContain(`Data cut time: ${CUT_TIME}`);
    expect(report1).toContain(
      "We compared 10 metrics; at 95 percent about 1 in 20 can look different by chance.",
    );
    expect(report1).toContain("Not blinded");
    expect(report1).toContain("Merge rate depends heavily on the project");
    expect(report1).not.toMatch(/significant|proves/i);

    const testsLine = report1.split("\n").find((line) => line.startsWith("| Tests passed |"))!;
    const mergedLine = report1.split("\n").find((line) => line.startsWith("| PRs merged |"))!;
    expect(testsLine).toContain("difference found in this sample");
    expect(mergedLine).not.toContain("difference found in this sample");
  });

  it("excludes model_mixed and mid-session changes with visible counts, excludes unknown costs from cost medians, and strips private text in public=1", () => {
    const exp = seedExperimentWithSamples(10, { clearDifference: false });
    // Add one model_mixed session, one setting_changed session, one unknown-cost session, and one skip.
    const mixedId = sessionId(901);
    insertHistory(db, mixedId, "secretorg/secretrepo#901", { tests: "passed" });
    insertUsage(db, mixedId, "claude-sonnet-4-6", 700, "mix-1");
    insertUsage(db, mixedId, "claude-opus-4-7", 300, "mix-2");
    insertExperimentAssignment(db, {
      sessionId: mixedId,
      experimentId: exp.id,
      armId: exp.arms[0].id,
      sequence: 20,
      provider: "claude",
      model: "sonnet",
      effort: null,
      assignedAt: STARTED,
    });

    const changedId = sessionId(902);
    insertHistory(db, changedId, "secretorg/secretrepo#902", { tests: "passed" });
    insertUsage(db, changedId, "claude-opus-4-7", 1000, "chg-1");
    insertExperimentAssignment(db, {
      sessionId: changedId,
      experimentId: exp.id,
      armId: exp.arms[1].id,
      sequence: 21,
      provider: "claude",
      model: "opus",
      effort: null,
      assignedAt: STARTED,
    });
    db.prepare("UPDATE experiment_assignments SET setting_changed = 1 WHERE session_id = ?").run(
      changedId,
    );

    const unpricedId = sessionId(903);
    insertHistory(db, unpricedId, "secretorg/secretrepo#903", { tests: "passed" });
    insertUsage(db, unpricedId, "unknown-future-model", 1000, "unp-1");
    insertExperimentAssignment(db, {
      sessionId: unpricedId,
      experimentId: exp.id,
      armId: exp.arms[0].id,
      sequence: 22,
      provider: "claude",
      model: "sonnet",
      effort: null,
      assignedAt: STARTED,
    });

    const skippedId = sessionId(904);
    insertHistory(db, skippedId, "secretorg/secretrepo#904", { tests: "passed" });
    recordExperimentSkip(db, exp.id, skippedId, ENDED);

    rebuildOutcomes(db, catalog, undefined);

    const privateReport = buildExperimentReport(db, exp.id, catalog, {
      public: false,
      dataCutTime: CUT_TIME,
    })!;
    expect(privateReport).toContain("Private Experiment Name Alpha");
    expect(privateReport).toContain("Excluded from experiment results: 2");
    expect(privateReport).toContain("Mid-session provider, model or effort change: 1");
    expect(privateReport).toContain("Mixed models (`model_mixed`): 1");
    expect(privateReport).toContain(
      "Unknown cost excluded from cost medians: Arm A = 1, Arm B = 0.",
    );
    expect(privateReport).toContain("Skipped experiment sessions: 1");
    expect(privateReport).toContain(mixedId);
    expect(privateReport).toContain(changedId);
    expect(privateReport).toContain("secretorg/secretrepo#901");

    const publicReport = buildExperimentReport(db, exp.id, catalog, {
      public: true,
      dataCutTime: CUT_TIME,
    })!;
    expect(publicReport).not.toContain("Private Experiment Name Alpha");
    expect(publicReport).not.toContain("secretorg");
    expect(publicReport).not.toContain("secretrepo");
    expect(publicReport).not.toContain("Secret issue title");
    expect(publicReport).not.toContain("Private notes");
    expect(publicReport).not.toMatch(/holt-[0-9a-f]{8}/);
    expect(publicReport).toContain("Excluded from experiment results: 2");
    expect(publicReport).toContain(
      "Unknown cost excluded from cost medians: Arm A = 1, Arm B = 0.",
    );
    expect(publicReport).toContain("Skipped experiment sessions: 1");
    expect(publicReport).not.toMatch(/significant|proves/i);
  });
});

describe("experiment API security and secret rejection", () => {
  let db: Db;

  beforeEach(() => {
    db = openDatabase(makeTempDir());
    migrate(db);
  });

  afterEach(() => db.close());

  it("enforces 401 without cookie, 403 wrong Origin, 403 agent socket, no-store, and rejects secrets in every text field", async () => {
    const audit = createAudit({ db, logger });
    const chatModels = makeChatModels(db);
    const app = buildApp({
      db,
      logger,
      signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit },
      evaluations: {
        db,
        rebuild: () => rebuildOutcomes(db, catalog, undefined),
        audit,
        catalog,
        chatModels,
        now: () => Date.parse(CUT_TIME),
        isAgentRequest: (request) => request.headers["x-test-channel"] === "agent",
      },
    });
    try {
      const signedIn = await app.inject({
        method: "POST",
        url: "/api/pair",
        headers: { origin: ORIGIN },
        payload: {
          code: formatPairingCode(createPairingCode(db, audit, "admin:test", {}).code),
          device_label: "phone",
        },
      });
      const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;

      const validPayload = {
        name: "Sonnet vs Opus",
        variable: "model",
        task_kind: "docs",
        arms: [
          { provider: "claude", model: "sonnet" },
          { provider: "claude", model: "opus" },
        ],
      };

      // Create valid experiment first so stop and report routes have a real target.
      const created = await app.inject({
        method: "POST",
        url: "/api/evaluations/experiments",
        headers: { cookie, origin: ORIGIN },
        payload: validPayload,
      });
      expect(created.statusCode).toBe(201);
      expect(created.headers["cache-control"]).toBe("no-store");
      const id = created.json<{ experiment: { id: number } }>().experiment.id;

      // Second running experiment for the same task kind is refused with 409.
      const duplicate = await app.inject({
        method: "POST",
        url: "/api/evaluations/experiments",
        headers: { cookie, origin: ORIGIN },
        payload: validPayload,
      });
      expect(duplicate.statusCode).toBe(409);

      // Auth, Origin and agent-socket rules on every new endpoint.
      for (const [method, url, payload] of [
        ["GET", "/api/evaluations/experiments", undefined],
        ["POST", "/api/evaluations/experiments", validPayload],
        ["POST", `/api/evaluations/experiments/${id}/stop`, {}],
        ["GET", `/api/evaluations/report.md?experiment=${id}`, undefined],
        ["GET", `/api/evaluations/report.md?experiment=${id}&public=1`, undefined],
      ] as const) {
        const extra = payload === undefined ? {} : { payload };
        expect(
          (await app.inject({ method, url, ...extra, headers: { origin: ORIGIN } })).statusCode,
          `${method} ${url} unauth`,
        ).toBe(401);
        expect(
          (
            await app.inject({
              method,
              url,
              ...extra,
              headers: { cookie, origin: "https://evil.invalid" },
            })
          ).statusCode,
          `${method} ${url} foreign origin`,
        ).toBe(403);
        expect(
          (
            await app.inject({
              method,
              url,
              ...extra,
              headers: { cookie, origin: ORIGIN, "x-test-channel": "agent" },
            })
          ).statusCode,
          `${method} ${url} agent socket`,
        ).toBe(403);
      }

      // Report route returns deterministic markdown with no-store.
      const reportRes = await app.inject({
        url: `/api/evaluations/report.md?experiment=${id}`,
        headers: { cookie },
      });
      expect(reportRes.statusCode).toBe(200);
      expect(reportRes.headers["cache-control"]).toBe("no-store");
      expect(reportRes.body).toContain("# Experiment report: Sonnet vs Opus");

      const publicRes = await app.inject({
        url: `/api/evaluations/report.md?experiment=${id}&public=1`,
        headers: { cookie },
      });
      expect(publicRes.statusCode).toBe(200);
      expect(publicRes.body).not.toContain("Sonnet vs Opus");

      // Stop experiment and verify audit contains ids only.
      const stopped = await app.inject({
        method: "POST",
        url: `/api/evaluations/experiments/${id}/stop`,
        headers: { cookie, origin: ORIGIN },
        payload: {},
      });
      expect(stopped.statusCode).toBe(200);
      expect(stopped.json<{ experiment: { status: string } }>().experiment.status).toBe("stopped");
      expect(
        db
          .prepare(
            "SELECT action, target, detail FROM audit WHERE action IN ('experiment.create', 'experiment.stop') ORDER BY id",
          )
          .all(),
      ).toEqual([
        { action: "experiment.create", target: String(id), detail: `{"experiment_id":${id}}` },
        { action: "experiment.stop", target: String(id), detail: `{"experiment_id":${id}}` },
      ]);

      // Reject github_pat_ and sk- strings in every text field.
      const secrets = [["github", "pat", "abc123"].join("_"), ["sk", "abc123"].join("-")];
      for (const secret of secrets) {
        const badPayloads = [
          { ...validPayload, name: `Test ${secret}` },
          { ...validPayload, task_kind: secret },
          {
            ...validPayload,
            arms: [
              { provider: secret, model: "sonnet" },
              { provider: "claude", model: "opus" },
            ],
          },
          {
            ...validPayload,
            arms: [
              { provider: "claude", model: secret },
              { provider: "claude", model: "opus" },
            ],
          },
          {
            ...validPayload,
            arms: [
              { provider: "claude", model: "sonnet" },
              { provider: secret, model: "opus" },
            ],
          },
          {
            ...validPayload,
            arms: [
              { provider: "claude", model: "sonnet" },
              { provider: "claude", model: secret },
            ],
          },
        ];
        for (const bad of badPayloads) {
          const res = await app.inject({
            method: "POST",
            url: "/api/evaluations/experiments",
            headers: { cookie, origin: ORIGIN },
            payload: bad,
          });
          expect(res.statusCode).toBe(400);
        }
      }

      // Non-chat provider is refused.
      const nonChat = await app.inject({
        method: "POST",
        url: "/api/evaluations/experiments",
        headers: { cookie, origin: ORIGIN },
        payload: {
          name: "Non chat",
          variable: "provider",
          task_kind: "docs",
          arms: [
            { provider: "claude", model: null },
            { provider: "shell", model: null },
          ],
        },
      });
      expect(nonChat.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe("end-to-end session assignment, concurrency, skip, own mode and mid-chat change", () => {
  it("refuses arm with 400, assigns balanced arms, skips with audit, respects own-mode Codex rule, releases failed starts, prevents duplicate concurrent slots, and excludes mid-chat switches", async () => {
    const items: Record<string, Record<string, unknown>> = {};
    const modes: Record<string, string> = {};
    for (let i = 1; i <= 12; i += 1) {
      const slug = `o${i}__r${i}__${i}`;
      items[slug] = { key: `o${i}/r${i}#${i}`, slug, status: "ready" };
      modes[slug] = i === 12 ? "own" : "draft";
    }
    const app = await startFullApp({
      items,
      modes,
      providers: PROVIDERS_CONFIG,
      sessions: { max_sessions: 10 },
    });
    const { cookie } = await app.pair();

    // 1. Create a model experiment for `docs`.
    const created = await app.inject(
      {
        method: "POST",
        url: "/api/evaluations/experiments",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          name: "Claude model test",
          variable: "model",
          task_kind: "docs",
          arms: [
            { provider: "claude", model: "sonnet" },
            { provider: "claude", model: "opus" },
          ],
        }),
      },
      cookie,
    );
    expect(created.statusCode, created.body).toBe(201);
    const exp = created.json<{
      experiment: { id: number; arms: [{ id: number }, { id: number }] };
    }>().experiment;

    // GET /api/sessions exposes task kinds and running experiments.
    const listed = await app.inject({ method: "GET", url: "/api/sessions" }, cookie);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      evaluation_task_kinds: ["bugfix", "test", "docs", "build", "refactor", "feature"],
      running_experiments: [{ id: exp.id, task_kind: "docs", variable: "model" }],
    });

    // 2. Request with an `arm` field is refused with 400.
    const withArm = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          key: "o1/r1#1",
          provider: "claude",
          kind: "chat",
          task_kind: "docs",
          arm: 0,
        }),
      },
      cookie,
    );
    expect(withArm.statusCode).toBe(400);

    // Secret-shaped task_kind is refused with 400.
    const secretTaskKind = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          key: "o1/r1#1",
          provider: "claude",
          kind: "chat",
          task_kind: ["github", "pat", "x"].join("_"),
        }),
      },
      cookie,
    );
    expect(secretTaskKind.statusCode).toBe(400);

    // 3. A failed start does not consume a slot.
    app.chat.failStart = "boom";
    const failedStart = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          key: "o11/r11#11",
          provider: "claude",
          kind: "chat",
          task_kind: "docs",
        }),
      },
      cookie,
    );
    app.chat.failStart = undefined;
    expect(failedStart.statusCode).toBe(502);
    expect(
      app.server.db
        .prepare("SELECT COUNT(*) AS n FROM experiment_assignments WHERE experiment_id = ?")
        .get(exp.id),
    ).toEqual({ n: 0 });

    // 4. Four simultaneous starts get distinct slots 0, 1, 2, 3 and balanced arms (2 and 2).
    const concurrent = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        app.inject(
          {
            method: "POST",
            url: "/api/sessions",
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({
              key: `o${n}/r${n}#${n}`,
              provider: "claude",
              kind: "chat",
              task_kind: "docs",
            }),
          },
          cookie,
        ),
      ),
    );
    for (const res of concurrent) {
      expect(res.statusCode, res.body).toBe(201);
      const session = res.json<{
        session: {
          id: string;
          task_kind: string;
          model: string;
          experiment: { experiment_id: number; arm_slot: 0 | 1; model: string };
        };
      }>().session;
      expect(session.task_kind).toBe("docs");
      expect(session.experiment.experiment_id).toBe(exp.id);
      expect(session.model).toBe(session.experiment.model);
    }
    const rows = app.server.db
      .prepare(
        "SELECT session_id, sequence, arm_id FROM experiment_assignments WHERE experiment_id = ? ORDER BY sequence",
      )
      .all(exp.id) as { session_id: string; sequence: number; arm_id: number }[];
    expect(rows.map((r) => r.sequence)).toEqual([0, 1, 2, 3]);
    expect(rows.filter((r) => r.arm_id === exp.arms[0].id)).toHaveLength(2);
    expect(rows.filter((r) => r.arm_id === exp.arms[1].id)).toHaveLength(2);

    // Audit entries for experiment.assign have ids only.
    const assignAudits = app.server.db
      .prepare("SELECT detail FROM audit WHERE action = 'experiment.assign'")
      .all() as { detail: string }[];
    expect(assignAudits).toHaveLength(4);
    for (const entry of assignAudits) {
      expect(Object.keys(JSON.parse(entry.detail) as object).sort()).toEqual([
        "arm_id",
        "experiment_id",
        "session_id",
      ]);
    }

    // 5. Mid-chat effort change excludes that session from experiment results.
    const switchedSessionId = rows[0]!.session_id;
    const ws = new WebSocket(`ws+unix://${app.webSocket}:/ws/chat/${switchedSessionId}`, {
      headers: { cookie, origin: ORIGIN, "x-forwarded-for": "100.64.0.2" },
    });
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (data: Buffer) =>
      frames.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>),
    );
    await once(ws, "open");
    await until(() => frames.some((f) => f["type"] === "replay"));
    const proc = app.chat.processes.find((p) => p.id === switchedSessionId)!;
    await until(() => proc.sent("user_message").length === 1);
    proc.say({ type: "assistant_text", text: "done" });
    proc.say({ type: "status", state: "idle" });
    proc.say({ type: "result", duration: 1, turns: 1 });
    const currentSession = (
      await app.inject({ method: "GET", url: `/api/sessions/${switchedSessionId}` }, cookie)
    ).json<{ session: { provider: string; model: string } }>().session;
    ws.send(
      JSON.stringify({
        type: "set_model",
        provider: currentSession.provider,
        model: currentSession.model,
        effort: "high",
      }),
    );
    await until(() => proc.sent("set_model_choice").length === 1);
    proc.say({
      type: "model_applied",
      provider: currentSession.provider,
      model: currentSession.model,
      effort: "high",
    });
    await until(() => {
      const flag = app.server.db
        .prepare("SELECT setting_changed FROM experiment_assignments WHERE session_id = ?")
        .get(switchedSessionId) as { setting_changed: number };
      return flag.setting_changed === 1;
    });
    ws.close();

    // 6. Skipping the experiment writes experiment.skipped and is counted in report.
    const skipped = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          key: "o5/r5#5",
          provider: "claude",
          kind: "chat",
          task_kind: "docs",
          skip_experiment: true,
        }),
      },
      cookie,
    );
    expect(skipped.statusCode, skipped.body).toBe(201);
    const skippedSession = skipped.json<{ session: { id: string; experiment: unknown } }>().session;
    expect(skippedSession.experiment).toBeNull();
    const skipAudit = app.server.db
      .prepare("SELECT target, detail FROM audit WHERE action = 'experiment.skipped'")
      .get() as { target: string; detail: string };
    expect(skipAudit).toEqual({
      target: skippedSession.id,
      detail: JSON.stringify({ experiment_id: exp.id, session_id: skippedSession.id }),
    });

    // 7. Stop and clean up one assigned session without passing task_kind -> keeps "docs" and assignment survives rebuild.
    const stopRes = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${switchedSessionId}/stop`,
        payload: "{}",
        headers: { "content-type": "application/json" },
      },
      cookie,
    );
    expect(stopRes.statusCode).toBe(200);
    const cleanupRes = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${switchedSessionId}/cleanup`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ force: true, confirmKey: "o1/r1#1", tests_result: "passed" }),
      },
      cookie,
    );
    expect(cleanupRes.statusCode, cleanupRes.body).toBe(200);
    expect(
      app.server.db
        .prepare("SELECT task_kind FROM session_history WHERE session_id = ?")
        .get(switchedSessionId),
    ).toEqual({ task_kind: "docs" });

    const rebuilt = await app.inject(
      {
        method: "POST",
        url: "/api/evaluations/rebuild",
        headers: { "content-type": "application/json" },
        payload: "{}",
      },
      cookie,
    );
    expect(rebuilt.statusCode).toBe(200);
    expect(
      app.server.db
        .prepare("SELECT experiment_id, task_kind FROM session_outcomes WHERE session_id = ?")
        .get(switchedSessionId),
    ).toEqual({ experiment_id: exp.id, task_kind: "docs" });

    const reportRes = await app.inject(
      { method: "GET", url: `/api/evaluations/report.md?experiment=${exp.id}` },
      cookie,
    );
    expect(reportRes.statusCode).toBe(200);
    expect(reportRes.body).toContain("Mid-session provider, model or effort change: 1");
    expect(reportRes.body).toContain("Skipped experiment sessions: 1");

    // 8. Provider experiment comparing claude vs codex still refuses `own` mode without consuming a slot.
    const providerExpRes = await app.inject(
      {
        method: "POST",
        url: "/api/evaluations/experiments",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          name: "Claude vs Codex",
          variable: "provider",
          task_kind: "bugfix",
          arms: [
            { provider: "claude", model: null },
            { provider: "codex", model: null },
          ],
        }),
      },
      cookie,
    );
    expect(providerExpRes.statusCode, providerExpRes.body).toBe(201);
    const providerExpId = providerExpRes.json<{ experiment: { id: number } }>().experiment.id;

    const ownRefused = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          key: "o12/r12#12",
          provider: "claude",
          kind: "chat",
          task_kind: "bugfix",
        }),
      },
      cookie,
    );
    expect(ownRefused.statusCode).toBe(400);
    expect(ownRefused.body).toMatch(/Codex is not available in own mode/i);
    expect(
      app.server.db
        .prepare("SELECT COUNT(*) AS n FROM experiment_assignments WHERE experiment_id = ?")
        .get(providerExpId),
    ).toEqual({ n: 0 });
  });
});
