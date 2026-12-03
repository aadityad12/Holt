import type { RunsResponse, ScoutSummaryResponse, WorkflowRun } from "@holt/shared";
import { useEffect, useId, useState } from "react";
import { ApiResponseError, UnauthorizedError } from "../api.js";

export const STALE_DATA_MS = 36 * 60 * 60 * 1000;
/** How long a refusal is shown for a run Holt's latest dispatch did not start. */
const REFUSAL_SHOWN_MS = 24 * 60 * 60 * 1000;
/** How often the ages and the limits are worked out again. */
const CLOCK_TICK_MS = 30_000;
const PACIFIC_TZ = "America/Los_Angeles";

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

const INBOX_BREAKDOWN_GROUPS = [
  { id: "waiting", label: "waiting" },
  { id: "ready", label: "ready" },
  { id: "pairing", label: "pairing" },
  { id: "briefings", label: "briefings" },
] as const;

const pacificPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const localDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

const pacificDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TZ,
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  // Not with `dateStyle` or `timeStyle`: the constructor throws.
  timeZoneName: "short",
});

function pacificParts(ms: number) {
  const parts = pacificPartsFormatter.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/** Returns the UTC epoch millisecond of 00:00:00 in America/Los_Angeles on `nowMs`'s Pacific date. */
export function pacificMidnightUtcMs(nowMs: number): number {
  const { year, month, day } = pacificParts(nowMs);
  let candidate = Date.UTC(year, month - 1, day, 8, 0, 0);
  for (let i = 0; i < 2; i += 1) {
    const p = pacificParts(candidate);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const targetAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
    candidate -= actualAsUtc - targetAsUtc;
  }
  return candidate;
}

function parseIsoMs(value: string | null | undefined): number | undefined {
  if (typeof value !== "string" || value === "") {
    return undefined;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The newest scan record, `log.runs[0]`. */
function newestScanRecord(scout: ScoutSummaryResponse | null): { at?: string; counts: string[] } {
  const first = scout?.log.runs[0];
  if (!isPlainRecord(first)) {
    return { counts: [] };
  }
  const counts: string[] = [];
  for (const key of ["raw", "eligible", "candidates"] as const) {
    const value = first[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      counts.push(`${key}: ${value}`);
    }
  }
  const at = first["at"];
  return typeof at === "string" && at !== "" ? { at, counts } : { counts };
}

function sortRunsNewestFirst(runs: readonly WorkflowRun[]): WorkflowRun[] {
  return [...runs].sort((left, right) => {
    if (left.created_at !== right.created_at) {
      return left.created_at < right.created_at ? 1 : -1;
    }
    return right.id - left.id;
  });
}

export interface RunAgainLimitsInput {
  now: number;
  runs: RunsResponse | null;
  scout: ScoutSummaryResponse | null;
}

export interface RunAgainLimitsResult {
  cap: number;
  used: number;
  cooldownMinutes: number;
  isRunning: boolean;
  disabled: boolean;
  reason: string | null;
}

/**
 * When a run started the routine, as far as Holt can tell. Without the time of
 * its routine step, a run that succeeded or is still going had started it by its
 * last update, and so may one whose jobs could not be read.
 */
function routineStartOf(run: WorkflowRun): number | undefined {
  const started = parseIsoMs(run.routine_started_at);
  if (started !== undefined) {
    return started;
  }
  // Null: the jobs were read, and the routine step did not succeed.
  if (run.routine_started_at === null || run.refusal_reason) {
    return undefined;
  }
  if (run.status !== "completed" && !ACTIVE_RUN_STATUSES.has(run.status ?? "")) {
    return undefined;
  }
  return parseIsoMs(run.updated_at) ?? parseIsoMs(run.created_at);
}

/**
 * The newest time the routine is known to have started. A scan record comes just
 * before it.
 */
function latestRoutineStartMs(
  nightly: readonly WorkflowRun[],
  scout: ScoutSummaryResponse | null,
): number | undefined {
  const times = nightly.map(routineStartOf);
  const scanMs = parseIsoMs(newestScanRecord(scout).at);
  // Only fall back to the scan timestamp when no nightly run at or after it
  // has already confirmed that the routine step did not succeed.
  const confirmedNoStartAfterScan =
    scanMs !== undefined &&
    nightly.some((run) => {
      if (run.routine_started_at !== null) {
        return false;
      }
      const runMs = parseIsoMs(run.updated_at) ?? parseIsoMs(run.created_at);
      return runMs !== undefined && runMs >= scanMs;
    });
  if (!confirmedNoStartAfterScan) {
    times.push(scanMs);
  }
  const known = times.filter((ms) => ms !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}

/**
 * The limits of "Run again" as far as Holt can tell. A convenience only: the
 * workflow's gate is the real check.
 */
export function evaluateRunAgainLimits({
  now,
  runs,
  scout,
}: RunAgainLimitsInput): RunAgainLimitsResult {
  const cap = scout?.run_again?.daily_cap ?? 1;
  const cooldownMinutes = scout?.run_again?.cooldown_minutes ?? 60;
  const nightly = runs?.workflows.nightly ?? [];

  const isRunning =
    runs?.nightly_dispatch?.status === "dispatched" ||
    runs?.nightly_dispatch?.status === "running" ||
    nightly.some((run) => ACTIVE_RUN_STATUSES.has(run.status ?? ""));

  // Scheduled runs do not count, and neither do runs the gate refused.
  const midnight = pacificMidnightUtcMs(now);
  const used = nightly.filter(
    (run) =>
      run.event === "workflow_dispatch" &&
      !run.refusal_reason &&
      (parseIsoMs(run.created_at) ?? -Infinity) >= midnight,
  ).length;

  const routineStart = latestRoutineStartMs(nightly, scout);
  const cooldownLeftMs =
    routineStart === undefined ? 0 : cooldownMinutes * 60_000 - Math.max(0, now - routineStart);

  let reason: string | null = null;
  if (runs === null) {
    reason = "Checking workflow runs…";
  } else if (isRunning) {
    reason = "A nightly run is in progress.";
  } else if (used >= cap) {
    reason = `Daily cap reached: ${used} of ${cap} extra per Pacific day used.`;
  } else if (cooldownLeftMs > 0) {
    const left = Math.ceil(cooldownLeftMs / 60_000);
    reason = `Cooldown: ${left} minute${left === 1 ? "" : "s"} left of ${cooldownMinutes} after a routine start.`;
  }

  return { cap, used, cooldownMinutes, isRunning, disabled: reason !== null, reason };
}

/**
 * Why the gate refused the newest manual run, when it did and the run is recent
 * or the one Holt's latest dispatch started.
 */
function refusalOf(
  nightly: readonly WorkflowRun[],
  dispatch: RunsResponse["nightly_dispatch"],
  now: number,
): string | null {
  const manual = nightly.find((run) => run.event === "workflow_dispatch");
  if (manual?.status !== "completed" || manual.conclusion !== "failure") {
    return null;
  }
  const recent = now - (parseIsoMs(manual.created_at) ?? -Infinity) <= REFUSAL_SHOWN_MS;
  return recent || dispatch?.run_id === manual.id ? manual.refusal_reason || null : null;
}

/** The time now, rendered again as it passes. Tests may fix it. */
function useNow(fixed: number | undefined): number {
  const [, setTicks] = useState(0);
  useEffect(() => {
    if (fixed !== undefined) {
      return undefined;
    }
    const timer = window.setInterval(() => setTicks((ticks) => ticks + 1), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [fixed]);
  return fixed ?? Date.now();
}

function safeGithubUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw === "") {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === "https:" &&
      parsed.origin === "https://github.com" &&
      parsed.username === "" &&
      parsed.password === ""
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function formatLocalAndPacific(iso: string): { local: string; pacific: string } | null {
  const ms = parseIsoMs(iso);
  if (ms === undefined) {
    return null;
  }
  const date = new Date(ms);
  return {
    local: localDateTimeFormatter.format(date),
    pacific: pacificDateTimeFormatter.format(date),
  };
}

function formatRelativeAge(
  generatedAt: string | null,
  now: number,
): {
  text: string;
  isStale: boolean;
  formatted: { local: string; pacific: string } | null;
} {
  const ms = parseIsoMs(generatedAt);
  if (ms === undefined || generatedAt === null) {
    return { text: "No scout data synced yet", isStale: false, formatted: null };
  }
  const diffMs = Math.max(0, now - ms);
  const isStale = now - ms > STALE_DATA_MS;
  const minutes = Math.floor(diffMs / 60_000);
  let relative: string;
  if (minutes < 1) {
    relative = "just now";
  } else if (minutes < 60) {
    relative = `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  } else {
    const hours = Math.floor(minutes / 60);
    if (hours < 48) {
      relative = `${hours} hour${hours === 1 ? "" : "s"} ago`;
    } else {
      const days = Math.floor(hours / 24);
      relative = `${days} day${days === 1 ? "" : "s"} ago`;
    }
  }
  return {
    text: `scout data from ${relative}`,
    isStale,
    formatted: formatLocalAndPacific(generatedAt),
  };
}

function nightlyStatusLabel(run: WorkflowRun): "queued" | "running" | "done" | "failed" {
  if (run.status === "completed") {
    return run.conclusion === "success" ? "done" : "failed";
  }
  if (run.status === "in_progress") {
    return "running";
  }
  return "queued";
}

function groupCount(scout: ScoutSummaryResponse | null, id: string): number {
  return scout?.inbox.find((group) => group.id === id)?.items.length ?? 0;
}

export interface DashboardHeaderProps {
  scout: ScoutSummaryResponse | null;
  runs: RunsResponse | null;
  onRunAgain: () => Promise<void>;
  now?: number;
}

export function DashboardHeader({ scout, runs, onRunAgain, now }: DashboardHeaderProps) {
  const headingId = useId();
  const dialogTitleId = useId();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const effectiveNow = useNow(now);
  const limits = evaluateRunAgainLimits({ now: effectiveNow, runs, scout });
  const isBusy = submitting || limits.isRunning;

  const scan = newestScanRecord(scout);
  const scanTime = scan.at !== undefined ? formatLocalAndPacific(scan.at) : null;

  const nightlyRuns = sortRunsNewestFirst(runs?.workflows.nightly ?? []);
  const latestNightly = nightlyRuns[0];
  const latestNightlyLabel = latestNightly !== undefined ? nightlyStatusLabel(latestNightly) : null;
  const latestNightlyTime =
    latestNightly !== undefined ? formatLocalAndPacific(latestNightly.created_at) : null;
  const latestNightlyUrl =
    latestNightly !== undefined ? safeGithubUrl(latestNightly.html_url) : null;

  const refusalReason = refusalOf(nightlyRuns, runs?.nightly_dispatch, effectiveNow);

  const freshness = formatRelativeAge(scout?.generated_at ?? null, effectiveNow);
  const syncError = scout?.sync.last_error ?? null;
  const showFreshnessWarning = freshness.isStale || syncError !== null;

  useEffect(() => {
    if (!confirmOpen) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmOpen]);

  const handleConfirm = async () => {
    setConfirmOpen(false);
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onRunAgain();
    } catch (error: unknown) {
      if (error instanceof UnauthorizedError) {
        return;
      }
      if (error instanceof ApiResponseError) {
        setSubmitError(error.detail ?? `Could not start run (${error.status}).`);
      } else if (error instanceof Error) {
        setSubmitError(error.message);
      } else {
        setSubmitError("Could not start run.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const confirmText =
    `Run the scan now and start the Claude routine. Each extra run uses your Claude quota. ` +
    `Allowed: ${limits.cap} extra per Pacific day (${limits.used} used today). ` +
    `Cooldown: ${limits.cooldownMinutes} minutes after a routine start. Run again?`;

  return (
    <section className="card dashboard-header" aria-labelledby={headingId}>
      <div className="dashboard-header-top">
        <div>
          <h2 id={headingId}>Overview</h2>
          <p className="dashboard-freshness">
            {freshness.formatted !== null ? (
              <time
                dateTime={scout?.generated_at ?? undefined}
                title={`Pacific: ${freshness.formatted.pacific}`}
              >
                {freshness.text}
              </time>
            ) : (
              freshness.text
            )}
          </p>
        </div>

        <div className="run-again-control">
          <button
            type="button"
            className="btn-primary"
            disabled={submitting || limits.disabled}
            onClick={() => setConfirmOpen(true)}
          >
            {isBusy ? "Running..." : "Run again"}
          </button>
          {limits.reason !== null ? <p className="run-again-reason">{limits.reason}</p> : null}
          {submitError !== null ? (
            <p className="error-text" role="alert">
              {submitError}
            </p>
          ) : null}
        </div>
      </div>

      {showFreshnessWarning ? (
        <div className="feed-notice dashboard-warning" role="status">
          {freshness.isStale ? <p>Scout data is stale (older than 36 hours).</p> : null}
          {syncError !== null ? <p>Sync error: {syncError}</p> : null}
        </div>
      ) : null}

      {refusalReason !== null ? (
        <div className="dashboard-refusal" role="status">
          <p>Refused: {refusalReason}</p>
        </div>
      ) : null}

      <div className="dashboard-metrics">
        <div className="dashboard-metric-card">
          <h3>Last run</h3>
          {scan.at !== undefined ? (
            <p className="dashboard-metric-primary">
              {scanTime !== null ? (
                <time dateTime={scan.at} title={`Pacific: ${scanTime.pacific}`}>
                  {scanTime.local}
                </time>
              ) : (
                scan.at
              )}
            </p>
          ) : (
            <p className="dashboard-metric-muted">No scan recorded yet</p>
          )}
          {scan.counts.length > 0 ? (
            <p className="dashboard-metric-sub">{scan.counts.join(" · ")}</p>
          ) : null}
          {latestNightly !== undefined && latestNightlyLabel !== null ? (
            <div className="dashboard-nightly-status">
              <span className={`badge badge--run-${latestNightlyLabel}`}>{latestNightlyLabel}</span>
              {latestNightlyTime !== null ? (
                <time
                  className="dashboard-metric-sub"
                  dateTime={latestNightly.created_at}
                  title={`Pacific: ${latestNightlyTime.pacific}`}
                >
                  {latestNightlyTime.local}
                </time>
              ) : null}
              {latestNightlyUrl !== null ? (
                <a
                  href={latestNightlyUrl}
                  className="feed-link"
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                >
                  View run
                </a>
              ) : null}
            </div>
          ) : (
            <p className="dashboard-metric-sub">
              {runs === null ? "Checking workflow runs…" : "No nightly runs recorded."}
            </p>
          )}
        </div>

        <div className="dashboard-metric-card">
          <h3>Needs you</h3>
          <p className="dashboard-metric-primary" data-testid="needs-you-total">
            {scout?.to_do ?? "—"}
          </p>
          <ul className="dashboard-breakdown">
            {INBOX_BREAKDOWN_GROUPS.map((group) => (
              <li key={group.id}>
                <span className="dashboard-breakdown-count">
                  {scout === null ? "—" : groupCount(scout, group.id)}
                </span>{" "}
                <span>{group.label}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="dashboard-metric-card">
          <h3>Contribution stats</h3>
          <dl className="dashboard-stats-grid">
            <div>
              <dt>Merged PRs</dt>
              <dd>{scout?.portfolio.merged_prs ?? "—"}</dd>
            </div>
            <div>
              <dt>Open PRs</dt>
              <dd>{scout?.portfolio.open_prs ?? "—"}</dd>
            </div>
            <div>
              <dt>Projects with a merged PR</dt>
              <dd>{scout?.portfolio.projects_with_merged_pr ?? "—"}</dd>
            </div>
          </dl>
        </div>
      </div>

      {confirmOpen ? (
        <div className="modal-backdrop">
          <div
            className="modal-dialog card"
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
          >
            <h3 id={dialogTitleId} className="modal-title">
              Confirm Run again
            </h3>
            <p className="modal-body">{confirmText}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-secondary"
                autoFocus
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={limits.disabled}
                onClick={() => void handleConfirm()}
              >
                Run again
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
