/**
 * When work that nobody watches must pause, or the owner must be told of it. Only the rule is
 * here: it reads the owner's two numbers and the limit readings Holt already keeps, and changes
 * nothing. The session manager asks it about each session (`SessionManager.superviseUnattended`).
 */
import {
  LIMIT_RULES,
  LIMIT_WINDOWS,
  UNATTENDED_DEFAULTS,
  type LimitProvider,
  type LimitWindow,
  type UnattendedSettings,
} from "@holt/shared";
import type { Db } from "../db.js";
import { latestLimit } from "../limits/store.js";

export function unattendedSettings(db: Db): UnattendedSettings {
  const row = db
    .prepare("SELECT reserve_percent, alert_hours FROM unattended_settings WHERE id = 1")
    .get() as UnattendedSettings | undefined;
  return row ?? UNATTENDED_DEFAULTS;
}

export function saveUnattendedSettings(db: Db, settings: UnattendedSettings): void {
  db.prepare(
    "INSERT INTO unattended_settings (id, reserve_percent, alert_hours) " +
      "VALUES (1, @reserve_percent, @alert_hours) ON CONFLICT (id) " +
      "DO UPDATE SET reserve_percent = excluded.reserve_percent, alert_hours = excluded.alert_hours",
  ).run(settings);
}

/** What is left in one window of a subscription. */
export interface QuotaLeft {
  provider: LimitProvider;
  window: LimitWindow;
  left_percent: number;
  /** In seconds, as the provider reports it. */
  resets_at: number;
}

/**
 * What the subscription has left, by window. A reading that is old, or of a window that has
 * reset since, says nothing about now and is left out.
 */
export function freshQuota(db: Db, provider: LimitProvider, now: number): QuotaLeft[] {
  return LIMIT_WINDOWS.flatMap((window) => {
    const reading = latestLimit(db, provider, window);
    if (
      reading === undefined ||
      reading.observed_at < now - LIMIT_RULES.alertFreshForMs ||
      reading.observed_at > now ||
      reading.resets_at * 1000 <= now
    )
      return [];
    const left_percent = Math.max(0, 100 - reading.used_percent);
    return [{ provider, window, left_percent, resets_at: reading.resets_at }];
  });
}

/**
 * How much of a window is kept back, in percent. This is where using up quota shortly before it
 * resets (#70) plugs in: it may keep back less than the owner's number for a window.
 */
export type ReserveOf = (quota: QuotaLeft, settings: UnattendedSettings) => number;
const ownersReserve: ReserveOf = (_quota, settings) => settings.reserve_percent;

export type UnattendedVerdict = "go_on" | "tell" | "pause_quota" | "pause_time";

export function judgeUnattended(
  work: { unattendedMs: number; quota: readonly QuotaLeft[] },
  settings: UnattendedSettings,
  reserveOf: ReserveOf = ownersReserve,
): UnattendedVerdict {
  if (work.quota.some((quota) => quota.left_percent < reserveOf(quota, settings)))
    return "pause_quota";
  if (work.unattendedMs < settings.alert_hours * 3_600_000) return "go_on";
  // Nothing says what the work costs, so it does not go on without a word from the owner.
  return work.quota.length === 0 ? "pause_time" : "tell";
}
