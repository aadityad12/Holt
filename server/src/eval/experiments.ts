import { createHash, randomBytes } from "node:crypto";
import {
  createExperimentRequestSchema,
  DEFAULT_TASK_KINDS,
  type ChatEffort,
  type ExperimentArmDto,
  type ExperimentDto,
  type ExperimentStatus,
  type ExperimentVariable,
  type RunningExperimentSummaryDto,
  type SessionExperimentDto,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { ChatModelRegistry } from "../chat/models.js";
import type { Db } from "../db.js";
import {
  evaluationName,
  experimentModelName,
  experimentName,
  type SessionOutcome,
} from "./fields.js";

/** All 6 balanced permutations of two Arm A (0) and two Arm B (1) assignments. */
const BLOCKS_OF_4: readonly (readonly [0 | 1, 0 | 1, 0 | 1, 0 | 1])[] = [
  [0, 0, 1, 1],
  [0, 1, 0, 1],
  [0, 1, 1, 0],
  [1, 0, 0, 1],
  [1, 0, 1, 0],
  [1, 1, 0, 0],
];

/** Deterministic permuted-block-of-4 assignment for `sequence` (0-based) from `seed`. */
export function armSlotForSequence(seed: number, sequence: number): 0 | 1 {
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new RangeError("sequence must be a non-negative integer");
  }
  const block = Math.floor(sequence / 4);
  const offset = sequence % 4;
  const digest = createHash("sha256")
    .update(`${seed >>> 0}:${block}`)
    .digest();
  const permutation = BLOCKS_OF_4[digest.readUInt32BE(0) % BLOCKS_OF_4.length]!;
  return permutation[offset]!;
}

export interface ExperimentRow {
  id: number;
  name: string;
  variable: ExperimentVariable;
  task_kind: string;
  seed: number;
  status: ExperimentStatus;
  created_at: string;
  stopped_at: string | null;
}

export interface ExperimentArmRow {
  id: number;
  experiment_id: number;
  slot: 0 | 1;
  provider: string;
  model: string | null;
}

export interface ExperimentWithArms extends ExperimentRow {
  arms: [ExperimentArmRow, ExperimentArmRow];
}

export interface ExperimentAssignmentDetail {
  session_id: string;
  experiment_id: number;
  arm_id: number;
  arm_slot: 0 | 1;
  sequence: number;
  assigned_provider: string;
  assigned_model: string | null;
  assigned_effort: ChatEffort | null;
  assigned_at: string;
  key: string | null;
  started_at: string | null;
  ended_at: string | null;
  setting_changed: boolean;
  model_mixed: boolean;
  outcome: SessionOutcome | null;
}

export interface ExperimentSkipRow {
  id: number;
  experiment_id: number;
  session_id: string | null;
  skipped_at: string;
  key: string | null;
}

export interface ExperimentAuditContext {
  actor: string;
  peer?: string;
}

export interface CreateExperimentDeps {
  chatModels?: ChatModelRegistry;
  taskKinds?: readonly string[];
  audit: AuditFn;
  context: ExperimentAuditContext;
  now?: () => number;
  /** Tests only: override the generated random seed. */
  seed?: number;
}

export type ExperimentMutationResult =
  { ok: true; experiment: ExperimentDto } | { ok: false; status: 400 | 404 | 409; error: string };

interface JoinedAssignmentRow {
  session_id: string;
  experiment_id: number;
  arm_id: number;
  arm_slot: 0 | 1;
  sequence: number;
  assigned_provider: string;
  assigned_model: string | null;
  assigned_effort: ChatEffort | null;
  setting_changed: number;
  assigned_at: string;
  current_provider: string | null;
  current_model: string | null;
  current_effort: ChatEffort | null;
  session_key: string | null;
  session_started_at: string | null;
  session_ended_at: string | null;
  history_key: string | null;
  history_started_at: string | null;
  history_ended_at: string | null;
  outcome_session_id: string | null;
  outcome_key: string | null;
  outcome_mode: SessionOutcome["mode"] | null;
  outcome_provider: string | null;
  outcome_model: string | null;
  outcome_model_mixed: 0 | 1 | null;
  outcome_task_kind: string | null;
  outcome_context_mode: "off" | null;
  outcome_tests_result: SessionOutcome["tests_result"] | null;
  outcome_input_tokens: number | null;
  outcome_output_tokens: number | null;
  outcome_cache_read_tokens: number | null;
  outcome_cache_write_tokens: number | null;
  outcome_cost_usd: number | null;
  outcome_duration_seconds: number | null;
  outcome_waiting_minutes: number | null;
  outcome_approvals: number | null;
  outcome_denials: number | null;
  outcome_pr_key: string | null;
  outcome_pr_opened: SessionOutcome["pr_opened"] | null;
  outcome_pr_status: SessionOutcome["pr_status"] | null;
  outcome_days_to_merge: number | null;
  outcome_changes_requested: 0 | 1 | null;
  outcome_review_rounds: number | null;
  outcome_experiment_id: number | null;
  outcome_experiment_arm_id: number | null;
}

function isSettingChanged(row: {
  setting_changed: number;
  assigned_provider: string;
  assigned_model: string | null;
  assigned_effort: string | null;
  current_provider: string | null;
  current_model: string | null;
  current_effort: string | null;
}): boolean {
  if (row.setting_changed === 1) return true;
  if (row.current_provider === null) return false;
  if (row.current_provider !== row.assigned_provider) return true;
  if (
    row.assigned_model !== null &&
    row.current_model !== null &&
    row.current_model !== row.assigned_model
  ) {
    return true;
  }
  return row.current_effort !== row.assigned_effort;
}

function loadArms(db: Db, experimentId: number): [ExperimentArmRow, ExperimentArmRow] | undefined {
  const rows = db
    .prepare(
      "SELECT id, experiment_id, slot, provider, model FROM experiment_arms WHERE experiment_id = ? ORDER BY slot ASC",
    )
    .all(experimentId) as ExperimentArmRow[];
  if (rows.length !== 2 || rows[0]!.slot !== 0 || rows[1]!.slot !== 1) return undefined;
  return [rows[0]!, rows[1]!];
}

export function loadExperimentWithArms(
  db: Db,
  experimentId: number,
): ExperimentWithArms | undefined {
  const row = db
    .prepare(
      "SELECT id, name, variable, task_kind, seed, status, created_at, stopped_at FROM experiments WHERE id = ?",
    )
    .get(experimentId) as ExperimentRow | undefined;
  if (row === undefined) return undefined;
  const arms = loadArms(db, row.id);
  if (arms === undefined) return undefined;
  return { ...row, arms };
}

export function findRunningExperiment(db: Db, taskKind: string): ExperimentWithArms | undefined {
  const row = db
    .prepare(
      "SELECT id, name, variable, task_kind, seed, status, created_at, stopped_at " +
        "FROM experiments WHERE task_kind = ? AND status = 'running'",
    )
    .get(taskKind) as ExperimentRow | undefined;
  if (row === undefined) return undefined;
  const arms = loadArms(db, row.id);
  if (arms === undefined) return undefined;
  return { ...row, arms };
}

export function listRunningExperiments(db: Db): RunningExperimentSummaryDto[] {
  return db
    .prepare(
      "SELECT id, name, variable, task_kind FROM experiments WHERE status = 'running' ORDER BY id ASC",
    )
    .all() as RunningExperimentSummaryDto[];
}

export function loadExperimentAssignments(
  db: Db,
  experimentId: number,
): ExperimentAssignmentDetail[] {
  const rows = db
    .prepare(
      `
      SELECT
        a.session_id,
        a.experiment_id,
        a.arm_id,
        arm.slot AS arm_slot,
        a.sequence,
        a.assigned_provider,
        a.assigned_model,
        a.assigned_effort,
        a.setting_changed,
        a.assigned_at,
        s.provider AS current_provider,
        s.model AS current_model,
        s.effort AS current_effort,
        s.key AS session_key,
        s.started_at AS session_started_at,
        s.ended_at AS session_ended_at,
        h.key AS history_key,
        h.started_at AS history_started_at,
        h.ended_at AS history_ended_at,
        o.session_id AS outcome_session_id,
        o.key AS outcome_key,
        o.mode AS outcome_mode,
        o.provider AS outcome_provider,
        o.model AS outcome_model,
        o.model_mixed AS outcome_model_mixed,
        o.task_kind AS outcome_task_kind,
        o.context_mode AS outcome_context_mode,
        o.tests_result AS outcome_tests_result,
        o.input_tokens AS outcome_input_tokens,
        o.output_tokens AS outcome_output_tokens,
        o.cache_read_tokens AS outcome_cache_read_tokens,
        o.cache_write_tokens AS outcome_cache_write_tokens,
        o.cost_usd AS outcome_cost_usd,
        o.duration_seconds AS outcome_duration_seconds,
        o.waiting_minutes AS outcome_waiting_minutes,
        o.approvals AS outcome_approvals,
        o.denials AS outcome_denials,
        o.pr_key AS outcome_pr_key,
        o.pr_opened AS outcome_pr_opened,
        o.pr_status AS outcome_pr_status,
        o.days_to_merge AS outcome_days_to_merge,
        o.changes_requested AS outcome_changes_requested,
        o.review_rounds AS outcome_review_rounds,
        o.experiment_id AS outcome_experiment_id,
        o.experiment_arm_id AS outcome_experiment_arm_id
      FROM experiment_assignments a
      JOIN experiment_arms arm ON arm.id = a.arm_id
      LEFT JOIN agent_sessions s ON s.id = a.session_id
      LEFT JOIN session_history h ON h.session_id = a.session_id
      LEFT JOIN session_outcomes o ON o.session_id = a.session_id
      WHERE a.experiment_id = ?
      ORDER BY a.sequence ASC, a.session_id ASC
    `,
    )
    .all(experimentId) as JoinedAssignmentRow[];

  return rows.map((row): ExperimentAssignmentDetail => {
    const outcome: SessionOutcome | null =
      row.outcome_session_id === null
        ? null
        : {
            session_id: row.outcome_session_id,
            key: row.outcome_key!,
            mode: row.outcome_mode!,
            provider: row.outcome_provider,
            model: row.outcome_model,
            model_mixed: row.outcome_model_mixed,
            task_kind: row.outcome_task_kind,
            context_mode: row.outcome_context_mode!,
            tests_result: row.outcome_tests_result!,
            input_tokens: row.outcome_input_tokens,
            output_tokens: row.outcome_output_tokens,
            cache_read_tokens: row.outcome_cache_read_tokens,
            cache_write_tokens: row.outcome_cache_write_tokens,
            cost_usd: row.outcome_cost_usd,
            duration_seconds: row.outcome_duration_seconds,
            waiting_minutes: row.outcome_waiting_minutes,
            approvals: row.outcome_approvals,
            denials: row.outcome_denials,
            pr_key: row.outcome_pr_key,
            pr_opened: row.outcome_pr_opened!,
            pr_status: row.outcome_pr_status!,
            days_to_merge: row.outcome_days_to_merge,
            changes_requested: row.outcome_changes_requested,
            review_rounds: row.outcome_review_rounds,
            experiment_id: row.outcome_experiment_id,
            experiment_arm_id: row.outcome_experiment_arm_id,
          };
    return {
      session_id: row.session_id,
      experiment_id: row.experiment_id,
      arm_id: row.arm_id,
      arm_slot: row.arm_slot,
      sequence: row.sequence,
      assigned_provider: row.assigned_provider,
      assigned_model: row.assigned_model,
      assigned_effort: row.assigned_effort,
      assigned_at: row.assigned_at,
      key: outcome?.key ?? row.history_key ?? row.session_key,
      started_at: row.history_started_at ?? row.session_started_at,
      ended_at: row.history_ended_at ?? row.session_ended_at,
      setting_changed: isSettingChanged(row),
      model_mixed: outcome?.model_mixed === 1,
      outcome,
    };
  });
}

export function loadExperimentSkips(db: Db, experimentId: number): ExperimentSkipRow[] {
  return db
    .prepare(
      `
      SELECT
        sk.id,
        sk.experiment_id,
        sk.session_id,
        sk.skipped_at,
        coalesce(h.key, s.key) AS key
      FROM experiment_skips sk
      LEFT JOIN session_history h ON h.session_id = sk.session_id
      LEFT JOIN agent_sessions s ON s.id = sk.session_id
      WHERE sk.experiment_id = ?
      ORDER BY sk.id ASC
    `,
    )
    .all(experimentId) as ExperimentSkipRow[];
}

function summarizeExperimentDto(db: Db, exp: ExperimentWithArms): ExperimentDto {
  const assignments = loadExperimentAssignments(db, exp.id);
  const skipped = (
    db
      .prepare("SELECT COUNT(*) AS n FROM experiment_skips WHERE experiment_id = ?")
      .get(exp.id) as { n: number }
  ).n;
  const armDto = (arm: ExperimentArmRow): ExperimentArmDto => {
    const mine = assignments.filter((row) => row.arm_id === arm.id);
    let included = 0;
    let excluded = 0;
    for (const row of mine) {
      if (row.outcome === null) continue;
      if (row.setting_changed || row.model_mixed) excluded += 1;
      else included += 1;
    }
    return {
      id: arm.id,
      slot: arm.slot,
      provider: arm.provider,
      model: arm.model,
      assigned: mine.length,
      included,
      excluded,
    };
  };
  return {
    id: exp.id,
    name: exp.name,
    variable: exp.variable,
    task_kind: exp.task_kind,
    seed: exp.seed,
    status: exp.status,
    created_at: exp.created_at,
    stopped_at: exp.stopped_at,
    arms: [armDto(exp.arms[0]), armDto(exp.arms[1])],
    skipped,
  };
}

export function getExperiment(db: Db, id: number): ExperimentDto | undefined {
  const exp = loadExperimentWithArms(db, id);
  return exp === undefined ? undefined : summarizeExperimentDto(db, exp);
}

export function listExperiments(db: Db): ExperimentDto[] {
  const rows = db
    .prepare(
      "SELECT id, name, variable, task_kind, seed, status, created_at, stopped_at " +
        "FROM experiments ORDER BY (status = 'running') DESC, created_at DESC, id DESC",
    )
    .all() as ExperimentRow[];
  const out: ExperimentDto[] = [];
  for (const row of rows) {
    const arms = loadArms(db, row.id);
    if (arms !== undefined) out.push(summarizeExperimentDto(db, { ...row, arms }));
  }
  return out;
}

export function createExperiment(
  db: Db,
  rawInput: unknown,
  deps: CreateExperimentDeps,
): ExperimentMutationResult {
  const parsed = createExperimentRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, status: 400, error: "bad experiment request" };
  }
  const { variable, arms } = parsed.data;
  const checkedName = experimentName.safeParse(parsed.data.name);
  if (!checkedName.success) {
    return { ok: false, status: 400, error: "invalid experiment name" };
  }
  const checkedTaskKind = evaluationName.safeParse(parsed.data.task_kind);
  const taskKinds = deps.taskKinds ?? DEFAULT_TASK_KINDS;
  if (!checkedTaskKind.success || !taskKinds.includes(checkedTaskKind.data)) {
    return { ok: false, status: 400, error: "choose a configured task kind" };
  }
  const [armA, armB] = arms;
  for (const arm of [armA, armB]) {
    if (!evaluationName.safeParse(arm.provider).success) {
      return { ok: false, status: 400, error: "invalid provider name" };
    }
    if (arm.model !== undefined && arm.model !== null) {
      if (!experimentModelName.safeParse(arm.model).success) {
        return { ok: false, status: 400, error: "invalid model name" };
      }
    }
  }
  const chatModels = deps.chatModels;
  if (chatModels === undefined) {
    return { ok: false, status: 400, error: "chat providers are not available" };
  }
  const normalizedArms: [
    { provider: string; model: string | null },
    { provider: string; model: string | null },
  ] = [
    { provider: armA.provider, model: armA.model ?? null },
    { provider: armB.provider, model: armB.model ?? null },
  ];
  if (variable === "model") {
    if (normalizedArms[0].provider !== normalizedArms[1].provider) {
      return {
        ok: false,
        status: 400,
        error: "a model experiment must compare two models on the same provider",
      };
    }
    if (normalizedArms[0].model === null || normalizedArms[1].model === null) {
      return { ok: false, status: 400, error: "both arms must name a model" };
    }
    if (normalizedArms[0].model === normalizedArms[1].model) {
      return { ok: false, status: 400, error: "the two arms must choose different models" };
    }
    for (const arm of normalizedArms) {
      const checked = chatModels.validateChoice({ provider: arm.provider, model: arm.model });
      if (!checked.ok) {
        return { ok: false, status: 400, error: checked.error };
      }
    }
  } else {
    if (normalizedArms[0].provider === normalizedArms[1].provider) {
      return { ok: false, status: 400, error: "the two arms must choose different providers" };
    }
    for (const arm of normalizedArms) {
      if (!chatModels.isChatProvider(arm.provider)) {
        return { ok: false, status: 400, error: "provider is not available for chat" };
      }
      if (arm.model !== null) {
        const checked = chatModels.validateChoice({ provider: arm.provider, model: arm.model });
        if (!checked.ok) {
          return { ok: false, status: 400, error: checked.error };
        }
      }
    }
  }

  const seed = (deps.seed ?? randomBytes(4).readUInt32BE(0)) >>> 0;
  const createdAt = new Date((deps.now ?? Date.now)()).toISOString();
  let id: number;
  try {
    id = db
      .transaction(() => {
        const inserted = db
          .prepare(
            "INSERT INTO experiments (name, variable, task_kind, seed, status, created_at) " +
              "VALUES (?, ?, ?, ?, 'running', ?) RETURNING id",
          )
          .get(checkedName.data, variable, checkedTaskKind.data, seed, createdAt) as { id: number };
        const insertArm = db.prepare(
          "INSERT INTO experiment_arms (experiment_id, slot, provider, model) VALUES (?, ?, ?, ?)",
        );
        insertArm.run(inserted.id, 0, normalizedArms[0].provider, normalizedArms[0].model);
        insertArm.run(inserted.id, 1, normalizedArms[1].provider, normalizedArms[1].model);
        return inserted.id;
      })
      .immediate();
  } catch (error) {
    if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      return {
        ok: false,
        status: 409,
        error: `a running experiment already exists for task kind ${checkedTaskKind.data}`,
      };
    }
    throw error;
  }

  deps.audit({
    actor: deps.context.actor,
    ...(deps.context.peer === undefined ? {} : { peer: deps.context.peer }),
    action: "experiment.create",
    target: String(id),
    result: "ok",
    detail: { experiment_id: id },
  });
  return { ok: true, experiment: getExperiment(db, id)! };
}

export function stopExperiment(
  db: Db,
  id: number,
  deps: { audit: AuditFn; context: ExperimentAuditContext; now?: () => number },
): ExperimentMutationResult {
  const existing = loadExperimentWithArms(db, id);
  if (existing === undefined) {
    return { ok: false, status: 404, error: "no such experiment" };
  }
  if (existing.status === "running") {
    const stoppedAt = new Date((deps.now ?? Date.now)()).toISOString();
    const changed = db
      .prepare(
        "UPDATE experiments SET status = 'stopped', stopped_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(stoppedAt, id);
    if (changed.changes === 1) {
      deps.audit({
        actor: deps.context.actor,
        ...(deps.context.peer === undefined ? {} : { peer: deps.context.peer }),
        action: "experiment.stop",
        target: String(id),
        result: "ok",
        detail: { experiment_id: id },
      });
    }
  }
  return { ok: true, experiment: getExperiment(db, id)! };
}

/**
 * Finds the lowest unused non-negative sequence slot for `experimentId`.
 * Reuses gaps left when a failed session start releases its assignment so
 * blocks of 4 remain balanced. Must be called inside an IMMEDIATE transaction.
 */
export function nextAssignmentSequence(db: Db, experimentId: number): number {
  const rows = db
    .prepare(
      "SELECT sequence FROM experiment_assignments WHERE experiment_id = ? ORDER BY sequence ASC",
    )
    .all(experimentId) as { sequence: number }[];
  let expected = 0;
  for (const row of rows) {
    if (row.sequence !== expected) return expected;
    expected += 1;
  }
  return expected;
}

export function insertExperimentAssignment(
  db: Db,
  assignment: {
    sessionId: string;
    experimentId: number;
    armId: number;
    sequence: number;
    provider: string;
    model: string | null;
    effort: ChatEffort | null;
    assignedAt: string;
  },
): void {
  db.prepare(
    "INSERT INTO experiment_assignments " +
      "(session_id, experiment_id, arm_id, sequence, assigned_provider, assigned_model, assigned_effort, assigned_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    assignment.sessionId,
    assignment.experimentId,
    assignment.armId,
    assignment.sequence,
    assignment.provider,
    assignment.model,
    assignment.effort,
    assignment.assignedAt,
  );
}

/** Releases an assignment when a session fails to start, freeing its slot. */
export function releaseExperimentAssignment(db: Db, sessionId: string): void {
  db.prepare("DELETE FROM experiment_assignments WHERE session_id = ?").run(sessionId);
}

export function recordExperimentSkip(
  db: Db,
  experimentId: number,
  sessionId: string,
  skippedAt: string,
): void {
  db.prepare(
    "INSERT INTO experiment_skips (experiment_id, session_id, skipped_at) VALUES (?, ?, ?)",
  ).run(experimentId, sessionId, skippedAt);
}

export function markExperimentSettingChanged(db: Db, sessionId: string): void {
  db.prepare("UPDATE experiment_assignments SET setting_changed = 1 WHERE session_id = ?").run(
    sessionId,
  );
}

interface SessionExperimentRow {
  session_id: string;
  experiment_id: number;
  experiment_name: string;
  arm_id: number;
  arm_slot: 0 | 1;
  variable: ExperimentVariable;
  arm_provider: string;
  arm_model: string | null;
  assigned_provider: string;
  assigned_model: string | null;
  assigned_effort: string | null;
  setting_changed: number;
  current_provider: string | null;
  current_model: string | null;
  current_effort: string | null;
}

function toSessionExperimentDto(row: SessionExperimentRow): SessionExperimentDto {
  return {
    experiment_id: row.experiment_id,
    experiment_name: row.experiment_name,
    arm_id: row.arm_id,
    arm_slot: row.arm_slot,
    variable: row.variable,
    provider: row.arm_provider,
    model: row.arm_model,
    setting_changed: isSettingChanged(row),
  };
}

export function getSessionExperiment(db: Db, sessionId: string): SessionExperimentDto | null {
  const row = db
    .prepare(
      `
      SELECT
        a.session_id,
        a.experiment_id,
        e.name AS experiment_name,
        a.arm_id,
        arm.slot AS arm_slot,
        e.variable,
        arm.provider AS arm_provider,
        arm.model AS arm_model,
        a.assigned_provider,
        a.assigned_model,
        a.assigned_effort,
        a.setting_changed,
        s.provider AS current_provider,
        s.model AS current_model,
        s.effort AS current_effort
      FROM experiment_assignments a
      JOIN experiments e ON e.id = a.experiment_id
      JOIN experiment_arms arm ON arm.id = a.arm_id
      LEFT JOIN agent_sessions s ON s.id = a.session_id
      WHERE a.session_id = ?
    `,
    )
    .get(sessionId) as SessionExperimentRow | undefined;
  return row === undefined ? null : toSessionExperimentDto(row);
}

export function getSessionExperiments(
  db: Db,
  sessionIds: readonly string[],
): Map<string, SessionExperimentDto> {
  const out = new Map<string, SessionExperimentDto>();
  if (sessionIds.length === 0) return out;
  const marks = sessionIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `
      SELECT
        a.session_id,
        a.experiment_id,
        e.name AS experiment_name,
        a.arm_id,
        arm.slot AS arm_slot,
        e.variable,
        arm.provider AS arm_provider,
        arm.model AS arm_model,
        a.assigned_provider,
        a.assigned_model,
        a.assigned_effort,
        a.setting_changed,
        s.provider AS current_provider,
        s.model AS current_model,
        s.effort AS current_effort
      FROM experiment_assignments a
      JOIN experiments e ON e.id = a.experiment_id
      JOIN experiment_arms arm ON arm.id = a.arm_id
      LEFT JOIN agent_sessions s ON s.id = a.session_id
      WHERE a.session_id IN (${marks})
    `,
    )
    .all(...sessionIds) as SessionExperimentRow[];
  for (const row of rows) {
    out.set(row.session_id, toSessionExperimentDto(row));
  }
  return out;
}
