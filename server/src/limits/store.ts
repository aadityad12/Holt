import {
  LIMIT_PROVIDERS,
  LIMIT_RULES,
  LIMIT_WINDOWS,
  LIMIT_WINDOW_MINUTES,
  type LimitAlertRequest,
  type LimitPlanRequest,
  type LimitProvider,
  type LimitReading,
  type LimitWindow,
  type ManualLimitRequest,
} from "@holt/shared";
import { z } from "zod";
import type { Db } from "../db.js";

const meta = {
  provider: z.enum(["codex", "gemini"]).optional(),
  observed_at: z.number().int().min(0).max(253_402_300_799_999),
  resets_at: z.number().int().min(0).max(253_402_300_799),
  used_percent: z.number().min(0).max(LIMIT_RULES.observedPercentCap),
  plan_type: z
    .enum(["free", "go", "plus", "pro", "team", "business", "enterprise", "edu"])
    .nullable(),
  credits: z
    .strictObject({
      has_credits: z.boolean().optional(),
      unlimited: z.boolean().optional(),
      balance: z.number().optional(),
    })
    .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 200)
    .nullable(),
};

export const extractedLimitSchema = z.discriminatedUnion("window", [
  z.strictObject({ ...meta, window: z.literal("5h"), window_minutes: z.literal(300) }),
  z.strictObject({ ...meta, window: z.literal("7d"), window_minutes: z.literal(10_080) }),
]);

export interface LimitSnapshot extends LimitReading {
  id: number;
  provider: LimitProvider;
  window: LimitWindow;
  resets_at: number;
  window_minutes: number;
  reset_inferred: number;
}

type NewSnapshot = Omit<LimitSnapshot, "id"> & {
  plan_type: string | null;
  credits: string | null;
};

export type ExtractedLimit = z.infer<typeof extractedLimitSchema>;

const snapshotColumns =
  "id, observed_at, provider, source, window, used_percent, resets_at, window_minutes, reset_inferred";

export function latestLimit(
  db: Db,
  provider: LimitProvider,
  window: LimitWindow,
): LimitSnapshot | undefined {
  return db
    .prepare(
      `SELECT ${snapshotColumns} FROM limit_snapshots
     WHERE provider = ? AND window = ? ORDER BY observed_at DESC, id DESC LIMIT 1`,
    )
    .get(provider, window) as LimitSnapshot | undefined;
}

/** Whether a reading says something about now: not old, and its window has not reset since. */
export function isFresh(
  { observed_at, resets_at }: Pick<LimitSnapshot, "observed_at" | "resets_at">,
  now: number,
): boolean {
  return (
    observed_at >= now - LIMIT_RULES.alertFreshForMs && observed_at <= now && resets_at * 1000 > now
  );
}

export function latestLimits(db: Db): LimitSnapshot[] {
  return LIMIT_PROVIDERS.flatMap((provider) =>
    LIMIT_WINDOWS.flatMap((window) => {
      const latest = latestLimit(db, provider, window);
      return latest === undefined ? [] : [latest];
    }),
  );
}

function snappedReset(db: Db, snapshot: NewSnapshot): number {
  const { resets_at: reportedReset, provider, window } = snapshot;
  const tolerance = LIMIT_RULES.resetToleranceSeconds;
  // A confirmed reset only joins another confirmed one. An inferred reset joins either, preferring
  // a confirmed one.
  const knownReset = db
    .prepare(
      "SELECT resets_at FROM limit_snapshots WHERE provider = ? AND window = ? " +
        "AND resets_at > ? AND resets_at < ? AND reset_inferred <= ? " +
        "ORDER BY reset_inferred, ABS(resets_at - ?), resets_at LIMIT 1",
    )
    .pluck()
    .get(
      provider,
      window,
      reportedReset - tolerance,
      reportedReset + tolerance,
      snapshot.reset_inferred,
      reportedReset,
    ) as number | undefined;
  return knownReset ?? reportedReset;
}

/**
 * Moves the inferred readings observed during a confirmed window onto its reset, so the window
 * counts as confirmed. Inferred readings never claim an alert, so no claim key changes.
 */
function confirmInferredReadings(db: Db, snapshot: NewSnapshot, resetsAt: number): number {
  const range = {
    provider: snapshot.provider,
    window: snapshot.window,
    resets_at: resetsAt,
    from: resetsAt * 1_000 - snapshot.window_minutes * 60_000,
    until: resetsAt * 1_000,
  };
  const where =
    "WHERE provider = @provider AND window = @window AND reset_inferred = 1 " +
    "AND observed_at > @from AND observed_at <= @until";
  const moved = db
    .prepare(
      `UPDATE OR IGNORE limit_snapshots SET resets_at = @resets_at, reset_inferred = 0 ${where}`,
    )
    .run(range).changes;
  // What is left repeats a confirmed reading exactly.
  return moved + db.prepare(`DELETE FROM limit_snapshots ${where}`).run(range).changes;
}

function insertSnapshot(db: Db, snapshot: NewSnapshot): number | undefined {
  const resetsAt = snappedReset(db, snapshot);
  const confirmed =
    snapshot.reset_inferred === 0 ? confirmInferredReadings(db, snapshot, resetsAt) : 0;
  const previous = db
    .prepare(
      "SELECT id, observed_at, used_percent, resets_at, reset_inferred FROM limit_snapshots " +
        "WHERE provider = @provider AND window = @window AND observed_at <= @observed_at " +
        "ORDER BY observed_at DESC, id DESC LIMIT 1",
    )
    .get(snapshot) as
    | Pick<LimitSnapshot, "id" | "observed_at" | "used_percent" | "resets_at" | "reset_inferred">
    | undefined;
  if (
    previous?.used_percent === snapshot.used_percent &&
    previous.resets_at === resetsAt &&
    previous.reset_inferred <= snapshot.reset_inferred &&
    snapshot.observed_at - previous.observed_at < LIMIT_RULES.snapshotIntervalMs
  ) {
    db.prepare(
      "INSERT INTO limit_repeats (provider, window, snapshot_id, observed_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (provider, window) DO UPDATE SET snapshot_id = excluded.snapshot_id, " +
        "observed_at = excluded.observed_at WHERE excluded.observed_at > limit_repeats.observed_at",
    ).run(snapshot.provider, snapshot.window, previous.id, snapshot.observed_at);
    // The confirmation was saved by moving the inferred readings.
    return confirmed > 0 ? previous.id : undefined;
  }

  return db
    .prepare(
      "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, resets_at, " +
        "window_minutes, plan_type, credits, reset_inferred) VALUES (@observed_at, @provider, @source, " +
        "@window, @used_percent, @resets_at, @window_minutes, @plan_type, @credits, @reset_inferred) " +
        "ON CONFLICT (provider, window, resets_at, used_percent, observed_at) DO UPDATE SET " +
        "reset_inferred = excluded.reset_inferred, source = excluded.source, " +
        "plan_type = excluded.plan_type, credits = excluded.credits " +
        "WHERE limit_snapshots.reset_inferred > excluded.reset_inferred RETURNING id",
    )
    .pluck()
    .get({ ...snapshot, resets_at: resetsAt }) as number | undefined;
}

/** Runs inside the usage collector's transaction, alongside its cursor. */
export function storeCodexLimits(
  db: Db,
  records: readonly ExtractedLimit[],
  now: number,
): LimitSnapshot[] {
  return storeProviderReadings(db, "codex", records, now, "codex_log").snapshots;
}

/** Runs inside the usage collector's transaction for any limit provider. */
export function storeProviderLimits(
  db: Db,
  provider: LimitProvider,
  records: readonly ExtractedLimit[],
  now: number,
  source: string,
): LimitSnapshot[] {
  return storeProviderReadings(db, provider, records, now, source).snapshots;
}

/** A Codex reading without credits, as a paired device sends it (#36). */
export type PushedLimit = Omit<ExtractedLimit, "credits"> & { credits?: ExtractedLimit["credits"] };

/**
 * Stores Codex readings under `source` (`codex_log`, or a paired device's label).
 * Returns the readings that became the latest of their window, and how many
 * readings were stored, repeated a stored one, or were observed after `now`.
 */
export function storeCodexReadings(
  db: Db,
  records: readonly PushedLimit[],
  now: number,
  source: string,
): { snapshots: LimitSnapshot[]; stored: number; duplicate: number; future: number } {
  return storeProviderReadings(db, "codex", records, now, source);
}

/** Stores readings for `provider` under `source`. */
export function storeProviderReadings(
  db: Db,
  provider: LimitProvider,
  records: readonly PushedLimit[],
  now: number,
  source: string,
): { snapshots: LimitSnapshot[]; stored: number; duplicate: number; future: number } {
  const inserted = new Map<LimitWindow, number>();
  let stored = 0;
  let duplicate = 0;
  let future = 0;
  for (const record of [...records].sort((a, b) => a.observed_at - b.observed_at)) {
    if (record.observed_at > now) {
      future += 1;
      continue;
    }
    const credits = record.credits ?? null;
    const id = insertSnapshot(db, {
      ...record,
      provider,
      source,
      plan_type: record.plan_type,
      credits: credits === null ? null : JSON.stringify(credits),
      reset_inferred: 0,
    });
    if (id === undefined) {
      duplicate += 1;
    } else {
      stored += 1;
      inserted.set(record.window, id);
    }
  }
  const snapshots = [...inserted].flatMap(([window, id]) => {
    const latest = latestLimit(db, provider, window);
    return latest?.id === id ? [latest] : [];
  });
  return { snapshots, stored, duplicate, future };
}

export function storeManualLimit(
  db: Db,
  request: ManualLimitRequest,
  now: number,
): {
  saved: boolean;
  latest?: LimitSnapshot;
} | null {
  const observedAt = request.observed_at ?? now;
  const windowMinutes = LIMIT_WINDOW_MINUTES[request.window];
  const durationSeconds = windowMinutes * 60;
  if (observedAt > now) return null;

  return db
    .transaction(() => {
      const known =
        request.resets_at === undefined
          ? (db
              .prepare(
                "SELECT resets_at, reset_inferred FROM limit_snapshots WHERE provider = ? AND window = ? " +
                  "AND resets_at BETWEEN ? AND ? ORDER BY reset_inferred, observed_at DESC, id DESC LIMIT 1",
              )
              .get(
                request.provider,
                request.window,
                Math.ceil(observedAt / 1_000),
                Math.floor(observedAt / 1_000) + durationSeconds,
              ) as Pick<LimitSnapshot, "resets_at" | "reset_inferred"> | undefined)
          : undefined;
      const resetsAt =
        request.resets_at ?? known?.resets_at ?? Math.floor(observedAt / 1_000) + durationSeconds;
      if (resetsAt * 1_000 < observedAt || resetsAt * 1_000 - observedAt > durationSeconds * 1_000)
        return null;
      const id = insertSnapshot(db, {
        provider: request.provider,
        window: request.window,
        used_percent: request.used_percent,
        observed_at: observedAt,
        resets_at: resetsAt,
        window_minutes: windowMinutes,
        source: "manual",
        plan_type: null,
        credits: null,
        reset_inferred: request.resets_at === undefined ? (known?.reset_inferred ?? 1) : 0,
      });
      if (id === undefined) return { saved: false };
      const latest = latestLimit(db, request.provider, request.window);
      return latest?.id === id ? { saved: true, latest } : { saved: true };
    })
    .immediate();
}

export function limitSettings(
  db: Db,
  provider: LimitProvider,
  window: LimitWindow,
): LimitAlertRequest {
  const settings = db
    .prepare(
      "SELECT provider, window, threshold, second_threshold FROM limit_alert_settings WHERE provider = ? AND window = ?",
    )
    .get(provider, window) as LimitAlertRequest | undefined;
  return (
    settings ?? {
      provider,
      window,
      threshold: LIMIT_RULES.defaultThreshold,
      second_threshold: null,
    }
  );
}

export function saveLimitSettings(db: Db, settings: LimitAlertRequest): void {
  db.prepare(
    "INSERT INTO limit_alert_settings (provider, window, threshold, second_threshold) " +
      "VALUES (@provider, @window, @threshold, @second_threshold) ON CONFLICT (provider, window) " +
      "DO UPDATE SET threshold = excluded.threshold, second_threshold = excluded.second_threshold",
  ).run(settings);
}

export function saveLimitPlan(db: Db, plan: LimitPlanRequest): void {
  db.prepare(
    "INSERT INTO plans (provider, effective_date, name, price_usd) " +
      "VALUES (@provider, @effective_date, @name, @price_usd) ON CONFLICT (provider, effective_date) " +
      "DO UPDATE SET name = excluded.name, price_usd = excluded.price_usd",
  ).run(plan);
}
