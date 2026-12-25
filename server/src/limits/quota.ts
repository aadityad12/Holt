/**
 * Which subscription a job of an app uses, and when it waits instead (docs/operations.md,
 * "Saving quota"). It goes by the limit readings Holt already keeps, never by one that is too
 * old, and writes each choice to the audit log before the job starts.
 */
import {
  LIMIT_PROVIDER_NAMES,
  LIMIT_WINDOW_NAMES,
  LIMIT_WINDOWS,
  QUOTA_APPS,
  QUOTA_DEFAULTS,
  type LimitProvider,
  type LimitWindow,
  type QuotaApp,
  type QuotaDecision,
  type QuotaReason,
  type QuotaResponse,
  type QuotaRule,
  type QuotaSettings,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { QuotaLeft, ReserveOf } from "../sessions/unattended.js";
import { isFresh, latestLimit, type LimitSnapshot } from "./store.js";

/** The last of a window that is never planned for: a reading is a few minutes behind. */
const NEVER_PLANNED_PERCENT = 5;
const DECISIONS_SHOWN = 5;
/** Keeps the record under what the audit log takes. */
const READINGS_MAX_CHARS = 500;
const HOUR_MS = 3_600_000;

/** What an app tells of its jobs. */
export interface QuotaUser {
  /** The provider the app chose for its next job. */
  first(): string | undefined;
  /** The providers the app can use at all. */
  offered(): string[];
  /** Its jobs that have not started. */
  waiting(): number;
  /** Looks again at the jobs that wait. */
  wake(): void;
}

/** A window that was over when jobs began to wait: only a newer reading or its reset clears it. */
interface Blocked {
  kind: LimitProvider;
  window: LimitWindow;
  resets_at: number;
}

interface Judged {
  provider: string;
  kind: LimitProvider | undefined;
  over: LimitSnapshot[];
  /** Of its fullest window, by the readings that count. */
  usedPercent: number;
  reason: "under" | "leftover" | "no_reading" | "all_over";
}

/** What a match needs of one subscription; null where Holt has never measured it. */
export interface MatchNeed {
  percent: Record<LimitWindow, number | null>;
  durationMs: number | null;
  /** When the last Arena run on it started: an earlier reading does not know what that used. */
  since: number;
}

/** "not_now": nothing is left over at the moment. */
type MatchRefusal = "not_now" | "no_reading" | "no_room" | "no_estimate" | "too_big" | "too_long";

export interface QuotaSaverOptions {
  db: Db;
  audit: AuditFn;
  /** The subscription a provider spends from, if Holt reads its limits. */
  kindOf: (provider: string) => LimitProvider | undefined;
  logger?: { warn: (fields: object, message: string) => void };
  now?: () => number;
}

export class QuotaSaver {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly users = new Map<QuotaApp, QuotaUser>();
  private readonly holds = new Map<QuotaApp, Blocked[]>();
  /** What was last written of a waiting match, so that the same answer is written once. */
  private readonly refused = new Map<string, QuotaReason>();
  /** The chats that were let into the owner's reserve, with the reset it is for. */
  private readonly letOn = new Map<string, number>();
  /** Looks for a match to start. Set by Arena. */
  matches: { count: () => number; wake: () => void } | undefined;

  static open(options: QuotaSaverOptions): QuotaSaver | undefined {
    const migrated = options.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quota_settings'")
      .get();
    return migrated === undefined ? undefined : new QuotaSaver(options);
  }

  private constructor(private readonly options: QuotaSaverOptions) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
  }

  register(app: QuotaApp, user: QuotaUser): void {
    this.users.set(app, user);
  }

  // The owner's rules.

  settings(): QuotaSettings {
    const row = this.db
      .prepare(
        "SELECT threshold_percent, leftover, leftover_hours FROM quota_settings WHERE id = 1",
      )
      .get() as (Omit<QuotaSettings, "leftover"> & { leftover: number }) | undefined;
    return row === undefined ? QUOTA_DEFAULTS : { ...row, leftover: row.leftover === 1 };
  }

  saveSettings(settings: QuotaSettings): void {
    this.db
      .prepare(
        "INSERT INTO quota_settings (id, threshold_percent, leftover, leftover_hours) " +
          "VALUES (1, @threshold_percent, @leftover, @leftover_hours) ON CONFLICT (id) DO UPDATE " +
          "SET threshold_percent = excluded.threshold_percent, leftover = excluded.leftover, " +
          "leftover_hours = excluded.leftover_hours",
      )
      .run({ ...settings, leftover: settings.leftover ? 1 : 0 });
  }

  rule(app: QuotaApp): QuotaRule {
    const row = this.db.prepare("SELECT when_low, also FROM quota_apps WHERE app = ?").get(app) as
      { when_low: QuotaRule["when_low"]; also: string } | undefined;
    if (row === undefined) return { app, when_low: "run", also: [] };
    return { app, when_low: row.when_low, also: JSON.parse(row.also) as string[] };
  }

  /** False when the rule names a provider the app cannot use. */
  saveRule({ app, when_low, also }: QuotaRule): boolean {
    const offered = this.users.get(app)?.offered() ?? [];
    if (!also.every((name) => offered.includes(name))) return false;
    this.db
      .prepare(
        "INSERT INTO quota_apps (app, when_low, also) VALUES (?, ?, ?) ON CONFLICT (app) " +
          "DO UPDATE SET when_low = excluded.when_low, also = excluded.also",
      )
      .run(app, when_low, JSON.stringify(also));
    return true;
  }

  /** The rules changed: what waited under the old ones is looked at again. */
  changed(): void {
    this.holds.clear();
    this.tick();
  }

  /** Looks again at everything that waits. Called each minute. */
  tick(): void {
    for (const user of [...this.users.values(), this.matches]) {
      try {
        user?.wake();
      } catch (error) {
        this.options.logger?.warn({ err: error }, "jobs that wait for quota were not looked at");
      }
    }
  }

  // Jobs of an app.

  /**
   * The provider a job starts on, or undefined when it has to wait. `first` is the one the app
   * chose; the others are those the owner allowed, as far as the app offers them.
   */
  route(app: QuotaApp, first: string, target: string): string | undefined {
    const { picked, judged, blocked } = this.judge(app, first);
    if (picked === undefined) {
      // Written once for each wait, and not for every job behind the first.
      if (!this.holds.has(app))
        this.record(app, "wait", null, "all_over", this.readingsOf(judged), target);
      this.holds.set(app, blocked!);
      return undefined;
    }
    const readings = this.readingsOf(judged);
    if (!this.record(app, "start", picked.provider, picked.reason, readings, target))
      return undefined;
    this.holds.delete(app);
    return picked.provider;
  }

  /** Whether the jobs of an app wait for room, and until when at the latest, in seconds. */
  heldUntil(app: QuotaApp): number | undefined {
    const hold = this.holds.get(app);
    if (hold === undefined) return undefined;
    const kinds = [...new Set(hold.map(({ kind }) => kind))];
    return Math.min(
      ...kinds.map((kind) =>
        Math.max(...hold.filter((one) => one.kind === kind).map((one) => one.resets_at)),
      ),
    );
  }

  /** `blocked` is there when no provider will do: what each of them is over. */
  private judge(
    app: QuotaApp,
    first: string,
  ): { picked?: Judged; judged: Judged[]; blocked?: Blocked[] } {
    const settings = this.settings();
    const { when_low, also } = this.rule(app);
    const offered = this.users.get(app)?.offered() ?? [];
    const names = new Set([first, ...also.filter((name) => offered.includes(name))]);
    const judged = [...names].map((name) => this.judgeProvider(name, settings));
    const held = this.holds.get(app) ?? [];
    const blocked: Blocked[] = [];
    for (const one of judged) {
      const { kind, over } = one;
      const all =
        kind === undefined
          ? []
          : [
              ...over.map(({ window, resets_at }) => ({ kind, window, resets_at })),
              // What made the jobs wait does not end because its reading grew old.
              ...held.filter(
                (hold) =>
                  hold.kind === kind &&
                  hold.resets_at * 1000 > this.now() &&
                  this.fresh(kind, hold.window) === undefined,
              ),
            ];
      if (all.length === 0) return { picked: one, judged };
      blocked.push(...all);
    }
    if (when_low === "wait") return { judged, blocked };
    // The one with the most room; the earlier one where they are even.
    const picked = judged.reduce((best, one) => (one.usedPercent < best.usedPercent ? one : best));
    return { picked, judged };
  }

  /** The app has no job left that waits, so the next one is judged by itself. */
  forget(app: QuotaApp): void {
    this.holds.delete(app);
  }

  private judgeProvider(provider: string, settings: QuotaSettings): Judged {
    const kind = this.options.kindOf(provider);
    const readings =
      kind === undefined ? [] : LIMIT_WINDOWS.flatMap((window) => this.fresh(kind, window) ?? []);
    const over = readings.filter(
      (reading) => reading.used_percent >= this.ceiling(reading, settings),
    );
    let reason: Judged["reason"] = "under";
    if (over.length > 0) reason = "all_over";
    else if (readings.length === 0) reason = "no_reading";
    else if (readings.some(({ used_percent }) => used_percent >= settings.threshold_percent))
      reason = "leftover";
    const usedPercent = Math.max(0, ...readings.map(({ used_percent }) => used_percent));
    return { provider, kind, over, usedPercent, reason };
  }

  /** How much of a window may be used: more of it shortly before a reset that is known. */
  private ceiling(reading: LimitSnapshot, settings: QuotaSettings): number {
    return this.isLeftover(reading, settings)
      ? Math.max(settings.threshold_percent, 100 - NEVER_PLANNED_PERCENT)
      : settings.threshold_percent;
  }

  /** Whether what is left of a window is soon lost, and the owner wants it used. */
  private isLeftover(
    { resets_at, reset_inferred }: Pick<LimitSnapshot, "resets_at" | "reset_inferred">,
    { leftover, leftover_hours }: QuotaSettings,
  ): boolean {
    return (
      leftover && reset_inferred === 0 && resets_at * 1000 - this.now() <= leftover_hours * HOUR_MS
    );
  }

  private fresh(kind: LimitProvider, window: LimitWindow): LimitSnapshot | undefined {
    const reading = latestLimit(this.db, kind, window);
    return reading !== undefined && isFresh(reading, this.now()) ? reading : undefined;
  }

  // Arena matches that wait for quota that is left over.

  /**
   * Why a match does not start now, or undefined when it does: each subscription it uses has a
   * window about to reset with room in it, and the match fits in every window and ends before
   * that reset. "not_now" is the usual answer, and is not written down. `needs` is undefined
   * when an account of the match is on no subscription Holt can read.
   */
  refuseMatch(
    id: string,
    needs: ReadonlyMap<LimitProvider, MatchNeed> | undefined,
  ): MatchRefusal | undefined {
    const settings = this.settings();
    if (!settings.leftover) return "not_now";
    const refusals: (MatchRefusal | undefined)[] =
      needs === undefined
        ? ["no_reading"]
        : [...needs].map(([kind, need]) => this.refuseNeed(kind, need, settings));
    const refusal = refusals.includes("not_now")
      ? "not_now"
      : refusals.find((one) => one !== undefined);
    if (refusal === "not_now") return refusal;
    const readings =
      needs === undefined
        ? "Holt cannot read the limits of every account it uses"
        : this.readingsOf([...needs.keys()].map((kind) => ({ provider: kind, kind })));
    if (refusal === undefined) {
      if (!this.record("arena", "start", null, "leftover", readings, id)) return "not_now";
      this.refused.delete(id);
    } else if (this.refused.get(id) !== refusal) {
      if (this.record("arena", "wait", null, refusal, readings, id)) this.refused.set(id, refusal);
    }
    return refusal;
  }

  private refuseNeed(
    kind: LimitProvider,
    need: MatchNeed,
    settings: QuotaSettings,
  ): MatchRefusal | undefined {
    const readings = LIMIT_WINDOWS.flatMap((window) => this.fresh(kind, window) ?? []).filter(
      ({ observed_at }) => observed_at > need.since,
    );
    if (readings.length < LIMIT_WINDOWS.length) return "no_reading";
    const left = readings.filter((reading) => this.isLeftover(reading, settings));
    if (left.length === 0) return "not_now";
    if (!left.some(({ used_percent }) => used_percent < settings.threshold_percent))
      return "no_room";
    let fits = true;
    for (const reading of readings) {
      const percent = need.percent[reading.window];
      if (percent === null || need.durationMs === null) return "no_estimate";
      if (reading.used_percent + percent > this.ceiling(reading, settings)) fits = false;
    }
    if (!fits) return "too_big";
    const firstReset = Math.min(...left.map(({ resets_at }) => resets_at)) * 1000;
    return this.now() + need.durationMs! > firstReset ? "too_long" : undefined;
  }

  // Chats nobody watches.

  /** Lets a chat use what the owner keeps back of a window that is about to reset. */
  reserveFor(sessionId: string): ReserveOf {
    return (quota, unattended) => {
      const kept = Math.min(unattended.reserve_percent, NEVER_PLANNED_PERCENT);
      if (
        quota.left_percent >= unattended.reserve_percent ||
        quota.left_percent < kept ||
        !this.isLeftover(quota, this.settings())
      )
        return unattended.reserve_percent;
      return this.recordLetOn(sessionId, quota) ? kept : unattended.reserve_percent;
    };
  }

  private recordLetOn(sessionId: string, { provider: kind, resets_at }: QuotaLeft): boolean {
    if (this.letOn.get(sessionId) === resets_at) return true;
    const readings = this.readingsOf([{ provider: kind, kind }]);
    if (!this.record("chat", "go_on", null, "leftover", readings, sessionId)) return false;
    for (const [id, reset] of this.letOn) if (reset * 1000 <= this.now()) this.letOn.delete(id);
    this.letOn.set(sessionId, resets_at);
    return true;
  }

  // The record.

  private record(
    app: QuotaDecision["app"],
    outcome: QuotaDecision["outcome"],
    provider: string | null,
    reason: QuotaReason,
    readings: string,
    target: string,
  ): boolean {
    const detail = { app, outcome, provider, reason, readings };
    return this.options.audit({
      actor: "system",
      action: "quota.choice",
      target,
      result: "ok",
      detail,
    }).ok;
  }

  /** The readings a choice went by, in words, with those that were too old to use. */
  private readingsOf(setups: readonly Pick<Judged, "provider" | "kind">[]): string {
    const texts = setups.map(({ provider, kind }) => {
      if (kind === undefined) return `${provider}: Holt cannot read its limits`;
      const windows = LIMIT_WINDOWS.map((window) => this.readingText(kind, window));
      return `${LIMIT_PROVIDER_NAMES[kind]}: ${windows.join(", ")}`;
    });
    return [...new Set(texts)].join("; ").slice(0, READINGS_MAX_CHARS);
  }

  private readingText(kind: LimitProvider, window: LimitWindow): string {
    const name = LIMIT_WINDOW_NAMES[window];
    const reading = latestLimit(this.db, kind, window);
    if (reading === undefined) return `no ${name} reading`;
    if (reading.resets_at * 1000 <= this.now()) return `${name} window reset since its reading`;
    if (!isFresh(reading, this.now())) return `${name} reading too old to use`;
    const minutes = Math.floor((this.now() - reading.observed_at) / 60_000);
    const age = minutes === 0 ? "just now" : `${minutes} min ago`;
    return `${name} ${Math.round(reading.used_percent)}% used (read ${age})`;
  }

  view(): QuotaResponse {
    const rows = this.db
      .prepare(
        "SELECT ts, detail FROM audit WHERE action = 'quota.choice' ORDER BY id DESC LIMIT ?",
      )
      .all(DECISIONS_SHOWN) as { ts: string; detail: string }[];
    return {
      settings: this.settings(),
      apps: QUOTA_APPS.flatMap((app) => {
        const user = this.users.get(app);
        if (user === undefined) return [];
        const first = user.first();
        const rule = this.rule(app);
        const offered = user.offered();
        return [
          {
            ...rule,
            also: rule.also.filter((name) => offered.includes(name)),
            first: first ?? null,
            others: offered.filter((name) => name !== first),
            waiting: user.waiting(),
            next: first === undefined ? null : (this.judge(app, first).picked?.provider ?? null),
            held_until: this.heldUntil(app) ?? null,
          },
        ];
      }),
      matches: this.matches?.count() ?? 0,
      decisions: rows.map(
        ({ ts, detail }) => ({ at: ts, ...(JSON.parse(detail) as object) }) as QuotaDecision,
      ),
    };
  }
}
