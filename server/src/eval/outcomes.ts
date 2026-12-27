import type { TestsResult } from "@holt/shared";
import type { Db } from "../db.js";
import { canonicalItemKey } from "../dispatch/contract.js";
import { MAX_EVENTS_PER_SESSION } from "../events/service.js";
import { priceForRecord, type PriceCatalog, type UsageCostInput } from "../usage/prices.js";
import {
  evaluationName,
  experimentModelName,
  prObservation,
  sessionOutcome,
  type SessionOutcome,
} from "./fields.js";
import type { EvaluationScoutSnapshot } from "./scout.js";

interface FinishedSession {
  session_id: string;
  key: string;
  mode: SessionOutcome["mode"];
  provider: string;
  started_at: string;
  ended_at: string | null;
  tests_result: TestsResult;
  task_kind: string | null;
}

interface HookEvent {
  event: string;
  received_at: string;
}

function elapsed(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function waitingMinutes(events: readonly HookEvent[], endedAt: string | null): number | null {
  // At the retention cap earlier waiting periods may already have been dropped.
  if (events.length === 0 || events.length >= MAX_EVENTS_PER_SESSION || endedAt === null)
    return null;
  let waitingSince: string | null = null;
  let total = 0;
  for (const event of events) {
    if (event.event === "Activity") {
      total += elapsed(waitingSince, event.received_at) ?? 0;
      waitingSince = null;
    } else {
      waitingSince ??= event.received_at;
    }
  }
  return (total + (elapsed(waitingSince, endedAt) ?? 0)) / 60_000;
}

function nameOrUnknown(value: string | null): string | null {
  const parsed = evaluationName.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function modelOrUnknown(value: string | null): string | null {
  const parsed = experimentModelName.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function summarizeUsage(
  sessionProvider: string,
  rows: readonly UsageCostInput[],
  catalog: PriceCatalog,
) {
  const models = new Map<string, { provider: string; model: string; output: number }>();
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost: number | null = rows.length === 0 ? null : 0;
  for (const row of rows) {
    const generated = row.output_tokens + row.reasoning_tokens;
    const id = JSON.stringify([row.provider, row.model]);
    const model = models.get(id) ?? { provider: row.provider, model: row.model, output: 0 };
    model.output += generated;
    models.set(id, model);
    input += row.input_tokens;
    output += generated;
    cacheRead += row.cache_read_tokens;
    cacheWrite += row.cache_write_5m_tokens + row.cache_write_1h_tokens;
    const { costUsd } = priceForRecord(catalog, row);
    cost = cost === null || costUsd === null ? null : cost + costUsd;
  }
  const [first, second] = [...models.values()].sort(
    (a, b) =>
      b.output - a.output || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
  return {
    provider: nameOrUnknown(first?.provider ?? sessionProvider),
    model: modelOrUnknown(first?.model ?? null),
    model_mixed:
      first === undefined ? null : second !== undefined && second.output > output / 10 ? 1 : 0,
    input_tokens: first === undefined ? null : input,
    output_tokens: first === undefined ? null : output,
    cache_read_tokens: first === undefined ? null : cacheRead,
    cache_write_tokens: first === undefined ? null : cacheWrite,
    cost_usd: cost,
  } satisfies Partial<SessionOutcome>;
}

/** Take the latest reading each day and preserve any changes request seen that day. */
export function recordPrObservation(db: Db, input: unknown): boolean {
  const parsed = prObservation.safeParse(input);
  if (!parsed.success) return false;
  db.prepare(
    `
    INSERT INTO pr_observations (pr_key, observed_at, waiting_on_you, changes_requested)
    VALUES (@pr_key, @observed_at, @waiting_on_you, @changes_requested)
    ON CONFLICT (pr_key, day) DO UPDATE SET
      observed_at = max(pr_observations.observed_at, excluded.observed_at),
      waiting_on_you = CASE WHEN excluded.observed_at >= pr_observations.observed_at
        THEN CASE WHEN excluded.observed_at = pr_observations.observed_at
          THEN coalesce(excluded.waiting_on_you, pr_observations.waiting_on_you)
          ELSE excluded.waiting_on_you END
        ELSE pr_observations.waiting_on_you END,
      changes_requested = CASE
        WHEN pr_observations.changes_requested = 1 OR excluded.changes_requested = 1 THEN 1
        ELSE coalesce(excluded.changes_requested, pr_observations.changes_requested)
      END
  `,
  ).run({ ...parsed.data, observed_at: new Date(parsed.data.observed_at).toISOString() });
  return true;
}

const INSERT_OUTCOME_SQL = `
  INSERT OR REPLACE INTO session_outcomes (
    session_id, key, mode, provider, model, model_mixed, task_kind, context_mode, tests_result,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_seconds,
    waiting_minutes, approvals, denials, pr_key, pr_opened, pr_status, days_to_merge,
    changes_requested, review_rounds, experiment_id, experiment_arm_id
  ) VALUES (
    @session_id, @key, @mode, @provider, @model, @model_mixed, @task_kind, @context_mode, @tests_result,
    @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @cost_usd, @duration_seconds,
    @waiting_minutes, @approvals, @denials, @pr_key, @pr_opened, @pr_status, @days_to_merge,
    @changes_requested, @review_rounds, @experiment_id, @experiment_arm_id
  )
`;

const REVIEWS_SQL = `
  WITH observations AS (
    SELECT *, lag(waiting_on_you) OVER (PARTITION BY pr_key ORDER BY day) AS previous
    FROM pr_observations
  )
  SELECT max(changes_requested) AS changes_requested,
    sum(CASE WHEN previous IS NOT NULL AND waiting_on_you IS NOT NULL
      THEN previous = 0 AND waiting_on_you = 1 END) AS review_rounds
  FROM observations WHERE pr_key = ?
`;

const USAGE_SQL = `
  SELECT ts, provider, model, service_tier, input_tokens, cache_read_tokens,
    cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests
  FROM usage_events WHERE session_id = ? ORDER BY id
`;

const EVENTS_SQL = `
  SELECT event, received_at FROM agent_events WHERE session_id = ? ORDER BY id
`;

/** Incrementally computes and upserts the outcome row for a single finished/cleaned session. */
export function rebuildSessionOutcome(
  db: Db,
  catalog: PriceCatalog,
  scout: EvaluationScoutSnapshot | undefined,
  sessionId: string,
): void {
  db.transaction(() => {
    const session = db
      .prepare(
        `
      SELECT h.session_id, h.key, h.mode, h.provider, h.started_at, h.ended_at, h.tests_result, h.task_kind
      FROM session_history h WHERE h.session_id = ? AND h.key IS NOT NULL
      UNION ALL
      SELECT s.id, s.key, s.mode, s.provider, s.started_at, s.ended_at, 'unknown', s.task_kind
      FROM agent_sessions s
      WHERE s.id = ? AND s.key IS NOT NULL AND s.status IN ('ended', 'exited')
        AND NOT EXISTS (SELECT 1 FROM session_history h WHERE h.session_id = s.id)
      LIMIT 1
    `,
      )
      .get(sessionId, sessionId) as FinishedSession | undefined;
    if (session === undefined) return;
    const reviews = db.prepare(REVIEWS_SQL);
    const usage = db.prepare(USAGE_SQL);
    const events = db.prepare(EVENTS_SQL);
    const decision = db
      .prepare(
        `
      SELECT
        sum(action = 'approval.decided' AND json_extract(detail, '$.decision') = 'approve') AS approvals,
        sum(action = 'approval.decided' AND json_extract(detail, '$.decision') = 'deny') AS denials
      FROM audit WHERE result = 'ok' AND action IN ('approval.requested', 'approval.decided') AND target = ?
    `,
      )
      .get(sessionId) as { approvals: number | null; denials: number | null } | undefined;
    const assignment = db
      .prepare("SELECT experiment_id, arm_id FROM experiment_assignments WHERE session_id = ?")
      .get(sessionId) as { experiment_id: number; arm_id: number } | undefined;
    const link = scout?.links.get(canonicalItemKey(session.key));
    const pr = link == null ? undefined : scout?.prs.get(link);
    const review =
      link == null
        ? undefined
        : (reviews.get(link) as Pick<SessionOutcome, "review_rounds" | "changes_requested">);
    const mergeMs = pr?.status === "merged" ? elapsed(pr.createdAt, pr.mergedAt) : null;
    const durationMs = elapsed(session.started_at, session.ended_at);
    const parsed = sessionOutcome.safeParse({
      session_id: session.session_id,
      key: session.key,
      mode: session.mode,
      task_kind: nameOrUnknown(session.task_kind),
      context_mode: "off",
      tests_result: session.tests_result,
      ...summarizeUsage(session.provider, usage.all(sessionId) as UsageCostInput[], catalog),
      duration_seconds: durationMs === null ? null : durationMs / 1000,
      waiting_minutes: waitingMinutes(events.all(sessionId) as HookEvent[], session.ended_at),
      approvals: decision?.approvals ?? null,
      denials: decision?.denials ?? null,
      pr_key: link ?? null,
      pr_opened: link === undefined ? "unknown" : link === null ? "no" : "yes",
      pr_status: pr?.status ?? "unknown",
      days_to_merge: mergeMs === null ? null : mergeMs / 86_400_000,
      changes_requested: review?.changes_requested ?? null,
      review_rounds: review?.review_rounds ?? null,
      experiment_id: assignment?.experiment_id ?? null,
      experiment_arm_id: assignment?.arm_id ?? null,
    });
    if (parsed.success) db.prepare(INSERT_OUTCOME_SQL).run(parsed.data);
  }).immediate();
}

export function rebuildOutcomes(
  db: Db,
  catalog: PriceCatalog,
  scout: EvaluationScoutSnapshot | undefined,
): void {
  db.transaction(() => {
    if (scout?.observedAt != null) {
      for (const pr of scout.prs.values()) {
        recordPrObservation(db, {
          pr_key: pr.key,
          observed_at: scout.observedAt,
          waiting_on_you: pr.waiting,
          changes_requested: pr.changesRequested,
        });
      }
    }

    const reviews = db.prepare(`
      WITH observations AS (
        SELECT *, lag(waiting_on_you) OVER (PARTITION BY pr_key ORDER BY day) AS previous
        FROM pr_observations
      )
      SELECT max(changes_requested) AS changes_requested,
        sum(CASE WHEN previous IS NOT NULL AND waiting_on_you IS NOT NULL
          THEN previous = 0 AND waiting_on_you = 1 END) AS review_rounds
      FROM observations WHERE pr_key = ?
    `);
    const usage = db.prepare(`
      SELECT ts, provider, model, service_tier, input_tokens, cache_read_tokens,
        cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests
      FROM usage_events WHERE session_id = ? ORDER BY id
    `);
    const events = db.prepare(`
      SELECT event, received_at FROM agent_events WHERE session_id = ? ORDER BY id
    `);
    // Cleanup deletes approval rows. The audit keeps the owner's decisions without reading tool text.
    const decisions = db
      .prepare(
        `
      SELECT target AS session_id,
        sum(action = 'approval.decided' AND json_extract(detail, '$.decision') = 'approve') AS approvals,
        sum(action = 'approval.decided' AND json_extract(detail, '$.decision') = 'deny') AS denials
      FROM audit WHERE result = 'ok' AND action IN ('approval.requested', 'approval.decided')
      GROUP BY target
    `,
      )
      .all() as { session_id: string; approvals: number | null; denials: number | null }[];
    const decisionsBySession = new Map(decisions.map((row) => [row.session_id, row]));
    const sessions = db
      .prepare(
        `
      SELECT h.session_id, h.key, h.mode, h.provider, h.started_at, h.ended_at, h.tests_result, h.task_kind
      FROM session_history h WHERE h.key IS NOT NULL
      UNION ALL
      SELECT s.id, s.key, s.mode, s.provider, s.started_at, s.ended_at, 'unknown', s.task_kind
      FROM agent_sessions s
      WHERE s.key IS NOT NULL AND s.status IN ('ended', 'exited')
        AND NOT EXISTS (SELECT 1 FROM session_history h WHERE h.session_id = s.id)
    `,
      )
      .all() as FinishedSession[];
    const assignments = db
      .prepare("SELECT session_id, experiment_id, arm_id FROM experiment_assignments")
      .all() as { session_id: string; experiment_id: number; arm_id: number }[];
    const assignmentBySession = new Map(assignments.map((row) => [row.session_id, row]));

    db.prepare("DELETE FROM session_outcomes").run();
    const insert = db.prepare(`
      INSERT INTO session_outcomes (
        session_id, key, mode, provider, model, model_mixed, task_kind, context_mode, tests_result,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_seconds,
        waiting_minutes, approvals, denials, pr_key, pr_opened, pr_status, days_to_merge,
        changes_requested, review_rounds, experiment_id, experiment_arm_id
      ) VALUES (
        @session_id, @key, @mode, @provider, @model, @model_mixed, @task_kind, @context_mode, @tests_result,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @cost_usd, @duration_seconds,
        @waiting_minutes, @approvals, @denials, @pr_key, @pr_opened, @pr_status, @days_to_merge,
        @changes_requested, @review_rounds, @experiment_id, @experiment_arm_id
      )
    `);
    for (const session of sessions) {
      const id = session.session_id;
      const link = scout?.links.get(canonicalItemKey(session.key));
      const pr = link == null ? undefined : scout?.prs.get(link);
      const review =
        link == null
          ? undefined
          : (reviews.get(link) as Pick<SessionOutcome, "review_rounds" | "changes_requested">);
      const decision = decisionsBySession.get(id);
      const assignment = assignmentBySession.get(id);
      const mergeMs = pr?.status === "merged" ? elapsed(pr.createdAt, pr.mergedAt) : null;
      const durationMs = elapsed(session.started_at, session.ended_at);
      const parsed = sessionOutcome.safeParse({
        session_id: id,
        key: session.key,
        mode: session.mode,
        task_kind: nameOrUnknown(session.task_kind),
        context_mode: "off",
        tests_result: session.tests_result,
        ...summarizeUsage(session.provider, usage.all(id) as UsageCostInput[], catalog),
        duration_seconds: durationMs === null ? null : durationMs / 1000,
        waiting_minutes: waitingMinutes(events.all(id) as HookEvent[], session.ended_at),
        approvals: decision?.approvals ?? null,
        denials: decision?.denials ?? null,
        pr_key: link ?? null,
        pr_opened: link === undefined ? "unknown" : link === null ? "no" : "yes",
        pr_status: pr?.status ?? "unknown",
        days_to_merge: mergeMs === null ? null : mergeMs / 86_400_000,
        changes_requested: review?.changes_requested ?? null,
        review_rounds: review?.review_rounds ?? null,
        experiment_id: assignment?.experiment_id ?? null,
        experiment_arm_id: assignment?.arm_id ?? null,
      });
      if (parsed.success) insert.run(parsed.data);
    }
  }).immediate();
}
