import type { SessionDto, SessionStatus } from "@holt/shared";
import { useEffect, useState } from "react";

export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  pending_attach: "Waiting to be opened",
  starting: "Starting",
  running: "Running",
  waiting: "Waiting for you",
  exited: "Ended",
  ended: "Ended",
};

/** Its work was cut without the owner asking for it, and goes on when they say so. */
export function isPaused(
  session: Pick<SessionDto, "can_continue" | "end_reason" | "paused">,
): boolean {
  return (
    session.paused != null ||
    // Chats that ended before Holt kept why it paused them.
    (session.can_continue === true && ["unattended", "lost"].includes(session.end_reason ?? ""))
  );
}

/** Ended to free its memory while it had nothing to do. */
export const isIdle = (session: Pick<SessionDto, "can_continue" | "end_reason">): boolean =>
  session.can_continue === true && session.end_reason === "idle";

export function sessionStatusLabel(
  session: Pick<SessionDto, "status" | "can_continue" | "end_reason" | "paused">,
): string {
  if (isPaused(session)) return "Paused";
  return isIdle(session) ? "Idle" : SESSION_STATUS_LABELS[session.status];
}

const PAUSE_REASON_LABELS: Record<string, string> = {
  approval: "A request was not answered",
  quota: "Close to the limit",
  time: "Nobody was watching",
  restart: "Holt restarted",
  unattended: "Nobody was watching",
  lost: "Holt restarted",
};

const END_REASON_LABELS: Record<string, string> = {
  stopped: "Stopped",
  attach_timeout: "Never opened",
  unattended: "Stopped, nobody was watching",
  start_failed: "The agent did not start",
  lost: "Cut off when Holt restarted",
  paused: "Paused",
  idle: "Idle",
};

/** What a provider is called: the config may name its chat `claude-chat`. */
export function providerLabel(name: string): string {
  const words = name.replace(/-chat$/, "").replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatRuntime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const pad = (value: number): string => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}h ${pad(minutes)}m`;
  return minutes > 0 ? `${minutes}m ${pad(whole % 60)}s` : `${whole}s`;
}

/** How a session ended, in plain words, or null when nothing says. */
export function formatSessionEndDetail(
  session: Pick<SessionDto, "status" | "exit_code" | "end_reason" | "can_continue" | "paused">,
): string | null {
  if (isPaused(session))
    return PAUSE_REASON_LABELS[session.paused?.reason ?? session.end_reason ?? ""] ?? null;
  const rawReason = session.end_reason?.trim() ?? "";
  const exitCode = session.exit_code;

  if (rawReason === "" || rawReason === "exited") {
    if (exitCode !== null && exitCode !== 0) return `Ended with an error (code ${exitCode})`;
    return exitCode === 0 || rawReason === "exited" || session.status === "exited"
      ? "Finished"
      : null;
  }

  const label = END_REASON_LABELS[rawReason] ?? rawReason;
  return exitCode !== null && exitCode !== 0 ? `${label} (code ${exitCode})` : label;
}

/** How long the agent has run, or ran. */
export function SessionRuntime({ session }: { session: SessionDto }) {
  const [now, setNow] = useState(Date.now);
  const live = session.agent_started_at !== null && session.ended_at === null;
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  if (session.agent_started_at === null) return <>not started</>;
  const end = session.ended_at === null ? now : Date.parse(session.ended_at);
  return <>{formatRuntime((end - Date.parse(session.agent_started_at)) / 1000)}</>;
}
