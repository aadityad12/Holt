/**
 * What a chat left running after its turn: the spinner, header status, strip above the
 * message box, and parsing of ended-work notes. All command and output strings come from
 * the agent side and are rendered strictly as React text nodes.
 */
import type { ChatWorkDto, SessionDto } from "@holt/shared";
import { useEffect, useState } from "react";
import { ApiResponseError, postStopWork, UnauthorizedError } from "../api.js";
import "./running-work.css";

const WORK_ENDED_NOTE_RE =
  /^"(.+)" (ended after .+|was stopped after .+|is no longer running\. It ended while Holt could not watch it\.)$/;

const COUNT_PREFIX_RE = /^\[\d{1,9}\/\d{1,9}\]\s+/;
const COUNT_ANY_RE = /\[\d{1,9}\/\d{1,9}\]/;

/** "2 h 5 min", "14 min", "30 s". Matches server/src/chat/work.ts. */
export function formatWorkElapsed(startedAt: string, now: number): string {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return "0 s";
  const seconds = Math.max(0, Math.round((now - started) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** Ticks while work is shown so elapsed time stays current without second-by-second churn. */
export function useWorkClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** Extracts command and tail from a server-generated work-ended chat note, or null. */
export function parseWorkEndedNote(text: string): { command: string; rest: string } | null {
  const match = WORK_ENDED_NOTE_RE.exec(text);
  return match === null ? null : { command: match[1]!, rest: match[2]! };
}

/** Progress text for the right side of the strip: "182 of 289" or "45%". */
export function formatWorkProgress(item: ChatWorkDto): string | null {
  if (item.progress === null) return null;
  if (item.line !== null && COUNT_ANY_RE.test(item.line)) {
    return `${item.progress.done} of ${item.progress.total}`;
  }
  return `${item.progress.done}%`;
}

/** Latest line text for the left side of the strip, stripping a leading `[n/m] ` when shown on the right. */
export function displayWorkLine(item: ChatWorkDto): string | null {
  if (item.line === null) return null;
  if (item.progress !== null && COUNT_PREFIX_RE.test(item.line)) {
    const rest = item.line.replace(COUNT_PREFIX_RE, "");
    return rest === "" ? item.line : rest;
  }
  return item.line;
}

/** Spinning ring that stands still under `prefers-reduced-motion: reduce`. Always decorative. */
export function WorkSpinner({ className = "" }: { className?: string }) {
  return (
    <span
      className={className === "" ? "work-spinner" : `work-spinner ${className}`}
      aria-hidden="true"
    />
  );
}

/** Header status replacing "Ready" while one or more commands run in the background. */
export function RunningWorkHeader({ work }: { work: readonly ChatWorkDto[] }) {
  const now = useWorkClock(work.length > 0);
  const first = work[0];
  if (first === undefined) return null;
  const elapsed = formatWorkElapsed(first.started_at, now);
  return (
    <span className="chat-state chat-state--work" data-kind="work">
      <WorkSpinner />
      <span className="work-header-text">
        <span className="work-header-prefix">Running:</span>
        <span className="work-header-cmd" title={first.command}>
          {first.command}
        </span>
        {work.length > 1 ? (
          <span className="work-header-more">(+{work.length - 1} more)</span>
        ) : null}
        <span aria-hidden="true">·</span>
        <span className="work-header-time">{elapsed}</span>
      </span>
    </span>
  );
}

export interface RunningWorkStripProps {
  sessionId: string;
  work: readonly ChatWorkDto[];
  onStopped?: (session: SessionDto) => void;
  onUnauthorized?: () => void;
}

/**
 * Strip directly above the chat composer listing each command the chat left running.
 * Does not use `aria-live` on ticking times or output lines so screen readers are not flooded;
 * a quiet announcement fires only when the set of running command IDs changes.
 */
export function RunningWorkStrip({
  sessionId,
  work,
  onStopped,
  onUnauthorized,
}: RunningWorkStripProps) {
  const now = useWorkClock(work.length > 0);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Readonly<Record<string, string>>>({});

  // Clear confirmation if the command ended on its own.
  useEffect(() => {
    if (confirmId !== null && !work.some((item) => item.id === confirmId)) {
      setConfirmId(null);
    }
  }, [work, confirmId]);

  if (work.length === 0) return null;

  const summary =
    work.length === 1
      ? `Running: ${work[0]!.command}`
      : `${work.length} commands running: ${work[0]!.command}`;

  const confirmStop = (item: ChatWorkDto): void => {
    setStoppingId(item.id);
    setErrorById((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    void postStopWork(sessionId, item.id).then(
      (body) => {
        setStoppingId(null);
        setConfirmId(null);
        onStopped?.(body.session);
      },
      (failure: unknown) => {
        setStoppingId(null);
        if (failure instanceof UnauthorizedError) {
          onUnauthorized?.();
          return;
        }
        const message =
          failure instanceof ApiResponseError && failure.detail
            ? failure.detail
            : "The command could not be stopped.";
        setErrorById((current) => ({ ...current, [item.id]: message }));
      },
    );
  };

  return (
    <div className="work-strip-list" role="region" aria-label="Running commands">
      {/* Announces when commands start or stop, never on elapsed time or output line updates. */}
      <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {summary}
      </span>
      {work.map((item) => {
        const elapsed = formatWorkElapsed(item.started_at, now);
        const progressLabel = formatWorkProgress(item);
        const lineText = displayWorkLine(item);
        const pct =
          item.progress === null
            ? null
            : Math.max(0, Math.min(100, Math.round((item.progress.done / item.progress.total) * 100)));
        const confirming = confirmId === item.id;
        const stopping = stoppingId === item.id;
        const error = errorById[item.id];

        return (
          <div key={item.id} className="work-strip" data-testid="running-work-item">
            <div className="work-strip-top">
              <code className="work-strip-cmd" title={item.command}>
                {item.command}
              </code>
              <span className="work-strip-time">{elapsed}</span>
              <button
                type="button"
                className="work-stop-btn"
                disabled={stopping}
                aria-expanded={confirming}
                onClick={() => setConfirmId(confirming ? null : item.id)}
              >
                Stop
              </button>
            </div>
            {pct !== null && item.progress !== null ? (
              <div
                className="work-bar"
                role="progressbar"
                aria-label={`Progress of ${item.command}`}
                aria-valuenow={item.progress.done}
                aria-valuemin={0}
                aria-valuemax={item.progress.total}
              >
                <span className="work-bar-fill" style={{ width: `${pct}%` }} />
              </div>
            ) : null}
            {lineText !== null || progressLabel !== null || !item.checked ? (
              <div className="work-strip-line">
                {lineText !== null ? (
                  <code className="work-strip-output" title={lineText}>
                    {lineText}
                  </code>
                ) : !item.checked ? (
                  <span className="work-strip-note">Checking whether it is still running…</span>
                ) : null}
                {progressLabel !== null ? (
                  <span className="work-strip-count">{progressLabel}</span>
                ) : null}
              </div>
            ) : null}
            {confirming ? (
              <div className="work-strip-confirm" role="group" aria-label="Confirm stop command">
                <p className="work-strip-confirm-text">Stop this running command?</p>
                <div className="work-strip-confirm-actions">
                  <button
                    type="button"
                    className="work-confirm-stop"
                    disabled={stopping}
                    onClick={() => confirmStop(item)}
                  >
                    {stopping ? "Stopping…" : "Stop command"}
                  </button>
                  <button
                    type="button"
                    className="work-confirm-cancel"
                    disabled={stopping}
                    onClick={() => setConfirmId(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
            {error !== undefined ? (
              <p className="work-strip-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
