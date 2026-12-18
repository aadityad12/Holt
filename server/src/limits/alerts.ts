import { LIMIT_RULES, type LimitProvider, type LimitWindow } from "@holt/shared";
import type { Db } from "../db.js";
import type { NtfyNotifier } from "../notify/ntfy.js";
import { limitSettings, type LimitSnapshot } from "./store.js";

interface LimitAlertOptions {
  db: Db;
  notifier: Pick<NtfyNotifier, "enabled" | "notifyLimit">;
  logger: { warn(fields: object, message: string): void };
  onSent?: (provider: LimitProvider, window: LimitWindow) => void;
  now?: () => number;
}

/** Claim before sending. An ambiguous timeout must not duplicate a phone notification. */
export function createLimitAlerts({
  db,
  notifier,
  logger,
  onSent,
  now = Date.now,
}: LimitAlertOptions) {
  return (snapshots: readonly LimitSnapshot[]): void => {
    if (!notifier.enabled) return;
    const currentTime = now();
    const cutoff = currentTime - LIMIT_RULES.alertFreshForMs;
    for (const snapshot of snapshots) {
      const { observed_at, resets_at, provider, window, used_percent } = snapshot;
      if (
        observed_at < cutoff ||
        observed_at > currentTime ||
        resets_at * 1_000 <= currentTime ||
        snapshot.reset_inferred === 1
      )
        continue;
      try {
        const { threshold, second_threshold } = limitSettings(db, provider, window);
        for (const level of [threshold, second_threshold]) {
          if (level === null || used_percent < level) continue;
          const key = [provider, window, resets_at, level] as const;
          const claim = db
            .prepare(
              "INSERT INTO limit_alerts (provider, window, resets_at, threshold) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT DO NOTHING",
            )
            .run(...key);
          if (claim.changes === 0) continue;
          void notifier
            .notifyLimit(snapshot)
            .then((outcome) => {
              if (outcome !== "sent" || !db.open) return;
              db.prepare(
                "UPDATE limit_alerts SET delivered = 1 WHERE provider = ? AND window = ? AND resets_at = ? AND threshold = ?",
              ).run(...key);
              onSent?.(provider, window);
            })
            .catch(() => logger.warn({ provider, window }, "subscription limit alert failed"));
        }
      } catch {
        logger.warn({ provider, window }, "subscription limit alert could not be recorded");
      }
    }
  };
}
