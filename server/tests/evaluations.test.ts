import { DEFAULT_TASK_KINDS, parseDashboardJson } from "@holt/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { openDatabase, type Db } from "../src/db.js";
import { evaluationsCsv, queryEvaluations } from "../src/eval/comparison.js";
import { prObservation, sessionOutcome, type SessionOutcome } from "../src/eval/fields.js";
import { rebuildOutcomes, recordPrObservation } from "../src/eval/outcomes.js";
import { scoutEvaluationSnapshot } from "../src/eval/scout.js";
import { buildApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { ScoutSync } from "../src/scout/sync.js";
import { loadPriceCatalog } from "../src/usage/prices.js";
import { ORIGIN } from "./dispatch-helpers.js";
import { TEST_SCOUT, allowEveryone, createLogCapture, makeTempDir } from "./helpers.js";
import { dashboard, makeRemote } from "./scout-helpers.js";

const PR = "o/r#100";
const PR_URL = "https://github.com/o/r/pull/100";
const BRIEFING = "Private author notes";
const STARTED = "2026-12-19T12:00:00.000Z";
const ENDED = "2026-12-19T12:05:00.000Z";
const MODEL = "claude-opus-4-7";
const logger = createLogger("error", createLogCapture().stream);
const catalog = loadPriceCatalog();
const fixtureKey = (number: number) => `holt-${number.toString(16).padStart(8, "0")}`;

function history(db: Db, id: string, key: string, tests = "unknown", provider = "claude") {
  db.prepare(
    `
    INSERT INTO session_history (session_id, key, repo, mode, provider, started_at, ended_at,
      outcome_note, created_at, tests_result, task_kind)
    VALUES (?, ?, 'o/r', 'draft', ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(id, key, provider, STARTED, ENDED, BRIEFING, ENDED, tests, DEFAULT_TASK_KINDS[0]);
}

function live(db: Db, id: string, status: string) {
  db.prepare(
    `
    INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir,
       briefing_dir, started_at, ended_at, started_by)
    VALUES (?, 'other/repo#2', 'other__repo__2', 'other/repo', 'own', 'codex', ?, ?, '.', '.', ?, ?, 'owner')
  `,
  ).run(id, id, status, STARTED, ENDED);
}

function useTokens(
  db: Db,
  id: string,
  model: string,
  output: number,
  dedupe: string,
  provider = "claude",
) {
  db.prepare(
    `
    INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id,
      input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens)
    VALUES (?, ?, ?, ?, 'synthetic', ?, 100, ?, 10, 20)
  `,
  ).run(Date.parse(STARTED), provider, model, id, dedupe, output);
}

function dataAt(day: number) {
  const result = parseDashboardJson(
    dashboard({
      generated_at: `2026-12-${day}T00:00:00Z`,
      inbox: [],
      in_flight: [],
    }),
  );
  if (!result.ok) throw new Error("bad dashboard fixture");
  return result.data;
}

function state(status = "merged", waiting?: boolean, changes = false) {
  return {
    suggestions: {
      "O/R#007": { pr_url: PR_URL, title: "Private issue title", briefing: BRIEFING },
      "o/r#8": { status: "claimed" },
    },
    contributions: {
      prs: [
        {
          repo: "o/r",
          number: 100,
          url: PR_URL,
          status,
          waiting_on_you: waiting,
          created_at: "2026-12-15T00:00:00Z",
          merged_at: status === "merged" ? "2026-12-17T12:00:00Z" : null,
          ...(changes ? { review_comments: [{ state: "CHANGES_REQUESTED", body: BRIEFING }] } : {}),
        },
      ],
    },
  };
}

describe("outcome rebuild", () => {
  let db: Db;

  beforeEach(() => {
    db = openDatabase(makeTempDir());
    migrate(db);
  });

  afterEach(() => db.close());

  const row = (id: string) =>
    db.prepare("SELECT * FROM session_outcomes WHERE session_id = ?").get(id) as SessionOutcome;

  it("joins history and finished sessions to Scout state and counts each PR once", () => {
    history(db, fixtureKey(1), "O/R#007", "passed");
    history(db, fixtureKey(2), "o/r#7", "not_run");
    history(db, fixtureKey(3), "o/r#8", "failed");
    history(db, fixtureKey(4), "o/r#9");
    live(db, fixtureKey(5), "ended");
    live(db, fixtureKey(6), "running");

    const snapshot = scoutEvaluationSnapshot(dataAt(20), state());
    rebuildOutcomes(db, catalog, snapshot);
    rebuildOutcomes(db, catalog, snapshot);
    expect(row(fixtureKey(1))).toMatchObject({
      pr_opened: "yes",
      pr_status: "merged",
      pr_key: PR,
      days_to_merge: 2.5,
      duration_seconds: 300,
    });
    expect(row(fixtureKey(3))).toMatchObject({
      pr_opened: "no",
      pr_key: null,
      pr_status: "unknown",
    });
    expect(row(fixtureKey(4))).toMatchObject({
      pr_opened: "unknown",
      pr_status: "unknown",
      pr_key: null,
      days_to_merge: null,
      review_rounds: null,
      changes_requested: null,
      waiting_minutes: null,
      cost_usd: null,
      approvals: null,
    });
    expect(row(fixtureKey(5))).toMatchObject({
      mode: "own",
      tests_result: "unknown",
      task_kind: null,
    });
    expect(row(fixtureKey(6))).toBeUndefined();

    const model = queryEvaluations(db).by_model.find((group) => group.provider === "claude");
    expect(model).toMatchObject({
      sessions: 4,
      tests_passed: { n: 3, count: 1 },
      pr_opened: { n: 2, count: 1 },
      pr_merged: { n: 1, count: 1 },
      pr_closed: { n: 1, count: 0 },
      cost_per_merge: { n: 0, value: null, excluded: 1 },
    });
    expect(evaluationsCsv(db)).toMatchObject({ count: 5 });
  });

  it("preserves extended model IDs like [1m] and avoids double-counting multi-model PR merges", () => {
    history(db, fixtureKey(1), "o/r#7", "passed", "claude");
    history(db, fixtureKey(2), "o/r#7", "passed", "claude");
    useTokens(db, fixtureKey(1), "claude-opus-4-6[1m]", 80, "u-ext-1", "claude");
    useTokens(db, fixtureKey(2), "claude-sonnet-4-6", 80, "u-ext-2", "claude");

    rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(20), state()));
    expect(row(fixtureKey(1)).model).toBe("claude-opus-4-6[1m]");
    const byModel = queryEvaluations(db).by_model;
    const totalMerged = byModel.reduce((sum, g) => sum + g.pr_merged.count, 0);
    // Shared multi-model PR is not credited to both models.
    expect(totalMerged).toBe(0);
  });

  it("uses the actual sample size to gate intervals and sums priced sessions per merged PR", () => {
    for (let i = 1; i <= 10; i++) {
      const id = fixtureKey(i);
      history(db, id, "o/r#7", i <= 5 ? "passed" : "failed");
      useTokens(db, id, MODEL, 80, `usage-${i}`);
      if (i !== 9 && i !== 10) continue;
      rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(20), state()));
      const group = queryEvaluations(db).by_model[0]!;
      expect(group.tests_passed).toMatchObject({ n: i, count: 5 });
      expect(group.tests_passed.interval === null).toBe(i === 9);
      expect(group.cost_per_merge).toEqual({
        n: 1,
        value: expect.closeTo(i * 0.00263, 8),
        excluded: 0,
      });
    }
  });

  it("records two observed rounds across days, preserves a seen review, and leaves one observation unknown", () => {
    history(db, fixtureKey(1), "o/r#7");
    for (const [day, waiting] of [
      [16, false],
      [17, true],
      [18, false],
      [19, true],
    ] as const) {
      rebuildOutcomes(
        db,
        catalog,
        scoutEvaluationSnapshot(dataAt(day), state("open", waiting, day === 17)),
      );
      if (day === 16) expect(row(fixtureKey(1)).review_rounds).toBeNull();
    }
    expect(row(fixtureKey(1))).toMatchObject({ review_rounds: 2, changes_requested: 1 });
    rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(20), state("closed")));
    expect(row(fixtureKey(1))).toMatchObject({
      pr_status: "closed",
      review_rounds: 2,
      changes_requested: 1,
    });
    rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(21), {}));
    expect(row(fixtureKey(1))).toMatchObject({
      pr_opened: "unknown",
      review_rounds: null,
      changes_requested: null,
    });
  });

  it("records one row per UTC day, never lets an older observation replace the latest waiting state", () => {
    recordPrObservation(db, {
      pr_key: PR,
      observed_at: `2026-12-20T12:00:00Z`,
      waiting_on_you: 0,
      changes_requested: 0,
    });
    recordPrObservation(db, {
      pr_key: PR,
      observed_at: `2026-12-20T15:00:00+06:00`,
      waiting_on_you: 1,
      changes_requested: 1,
    });
    expect(db.prepare("SELECT * FROM pr_observations").all()).toEqual([
      {
        day: "2026-12-20",
        pr_key: PR,
        observed_at: "2026-12-20T12:00:00.000Z",
        waiting_on_you: 0,
        changes_requested: 1,
      },
    ]);
  });

  it("counts reviewed approvals and waiting time and never prices a partial session", () => {
    for (let i = 1; i <= 6; i++) {
      const id = fixtureKey(i);
      history(db, id, "o/r#7");
      useTokens(db, id, MODEL, 80, `usage-${i}`);
    }
    useTokens(db, fixtureKey(6), "unknown-model", 20, "unpriced", "codex");
    const id = fixtureKey(6);
    live(db, id, "ended");
    const insertEvent = db.prepare(
      "INSERT INTO agent_events (session_id, event, received_at) VALUES (?, ?, ?)",
    );
    insertEvent.run(id, "Notification", "2026-12-19T12:01:00Z");
    insertEvent.run(id, "PermissionRequest", "2026-12-19T12:01:10Z");
    insertEvent.run(id, "Activity", "2026-12-19T12:02:30Z");
    insertEvent.run(id, "Stop", "2026-12-19T12:04:30Z");
    const audit = createAudit({ db, logger });
    for (const decision of ["approve", "approve", "deny"]) {
      expect(
        audit({
          actor: "owner:test",
          action: "approval.decided",
          target: id,
          result: "ok",
          detail: { decision },
        }).ok,
      ).toBe(true);
    }
    rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(20), state()));
    expect(row(id)).toMatchObject({
      model: MODEL,
      model_mixed: 1,
      waiting_minutes: 2,
      approvals: 2,
      denials: 1,
      input_tokens: 200,
      output_tokens: 100,
      cache_read_tokens: 20,
      cache_write_tokens: 40,
      cost_usd: null,
    });
    expect(queryEvaluations(db).by_model[0]).toMatchObject({
      sessions: 6,
      tokens: { n: 6, value: 210 },
      cost: { n: 5, value: expect.any(Number) },
      unknown_cost: 1,
      cost_per_merge: { n: 0, excluded: 1 },
    });
  });

  it("rejects a token-shaped value in each field of both writers", () => {
    const secretShapes = [["github", "pat", "fixture"].join("_"), ["sk", "fixture"].join("-")];
    history(db, fixtureKey(1), "o/r#7");
    rebuildOutcomes(db, catalog, undefined);
    const outcome = row(fixtureKey(1));
    const observation = {
      pr_key: PR,
      observed_at: STARTED,
      waiting_on_you: 1,
      changes_requested: null,
    } as const;
    for (const secret of secretShapes) {
      for (const key of Object.keys(outcome)) {
        expect(sessionOutcome.safeParse({ ...outcome, [key]: secret }).success, key).toBe(false);
      }
      for (const key of Object.keys(observation)) {
        const invalid = { ...observation, [key]: secret };
        expect(prObservation.safeParse(invalid).success, key).toBe(false);
        expect(recordPrObservation(db, invalid)).toBe(false);
      }
      history(db, fixtureKey(2), "o/r#8", "unknown", secret);
      useTokens(db, fixtureKey(2), secret, 80, secret);
      rebuildOutcomes(db, catalog, undefined);
      expect(row(fixtureKey(2))).toMatchObject({ model: null });
      expect(evaluationsCsv(db).csv).not.toContain(secret);
      db.prepare("DELETE FROM session_history WHERE session_id = ?").run(fixtureKey(2));
      db.prepare("DELETE FROM usage_events WHERE session_id = ?").run(fixtureKey(2));
    }
    expect(db.prepare("SELECT * FROM pr_observations").all()).toEqual([]);
  });

  it("rebuilds on a real Scout sync of a fixture checkout, with state changes reflected", async () => {
    const remote = makeRemote();
    history(db, fixtureKey(1), "o/r#7");
    const sync = new ScoutSync({
      config: TEST_SCOUT,
      dataDir: makeTempDir(),
      remoteUrl: remote.url,
      onEvaluationSync: (snapshot) => rebuildOutcomes(db, catalog, snapshot),
    });
    try {
      remote.commit({
        "dashboard.json": JSON.stringify(dataAt(20)),
        "state.json": JSON.stringify(state("open", false)),
      });
      await sync.syncNow();
      expect(row(fixtureKey(1))).toMatchObject({ pr_status: "open", review_rounds: null });
      remote.commit({
        "dashboard.json": JSON.stringify(dataAt(21)),
        "state.json": JSON.stringify(state("open", true, true)),
      });
      await sync.syncNow();
      expect(row(fixtureKey(1))).toMatchObject({
        pr_status: "open",
        review_rounds: 1,
        changes_requested: 1,
      });
    } finally {
      await sync.stop();
    }
  });

  it("requires owner sign-in and same origin for the API and exports keys and numeric values only", async () => {
    history(db, fixtureKey(1), "o/r#7", "passed");
    const audit = createAudit({ db, logger });
    const rebuild = () =>
      rebuildOutcomes(db, catalog, scoutEvaluationSnapshot(dataAt(20), state()));
    const app = buildApp({
      db,
      logger,
      signIn: {
        publicOrigin: ORIGIN,
        identity: allowEveryone,
        audit,
      },
      evaluations: {
        db,
        rebuild,
        audit,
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
      expect(signedIn.statusCode).toBe(200);
      const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
      for (const [method, url] of [
        ["GET", "/api/evaluations"],
        ["GET", "/api/evaluations.csv"],
        ["POST", "/api/evaluations/rebuild"],
      ] as const) {
        const payload = method === "POST" ? { payload: {} } : {};
        expect(
          (await app.inject({ method, url, ...payload, headers: { origin: ORIGIN } })).statusCode,
        ).toBe(401);
        expect(
          (
            await app.inject({
              method,
              url,
              ...payload,
              headers: { cookie, origin: "https://foreign.invalid" },
            })
          ).statusCode,
        ).toBe(403);
        expect(
          (
            await app.inject({
              method,
              url,
              ...payload,
              headers: { cookie, origin: ORIGIN, "x-test-channel": "agent" },
            })
          ).statusCode,
        ).toBe(403);
      }
      const rebuilt = await app.inject({
        method: "POST",
        url: "/api/evaluations/rebuild",
        headers: { cookie, origin: ORIGIN },
        payload: {},
      });
      expect(rebuilt.statusCode).toBe(200);
      expect(rebuilt.json()).toMatchObject({
        by_model: [{ sessions: 1, tests_passed: { n: 1, count: 1 } }],
      });
      const csv = await app.inject({ url: "/api/evaluations.csv", headers: { cookie } });
      expect(csv.statusCode).toBe(200);
      expect(csv.headers["cache-control"]).toBe("no-store");
      expect(csv.body).not.toMatch(/Private|briefing|title|unknown/i);
      expect(csv.body).toContain(`${fixtureKey(1)},o/r#7,claude,,`);
      expect(csv.body).toContain(PR);
      expect(
        db.prepare("SELECT detail FROM audit WHERE action = 'evaluations.export'").get(),
      ).toEqual({ detail: '{"row_count":1}' });
    } finally {
      await app.close();
    }
  });
});
