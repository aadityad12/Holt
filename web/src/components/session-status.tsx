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

/** Ended without the owner asking for it, and a message continues it. */
export function isPaused(session: Pick<SessionDto, "can_continue" | "end_reason">): boolean {
  return session.can_continue === true && ["unattended", "lost"].includes(session.end_reason ?? "");
}

export function sessionStatusLabel(
  session: Pick<SessionDto, "status" | "can_continue" | "end_reason">,
): string {
  return isPaused(session) ? "Paused" : SESSION_STATUS_LABELS[session.status];
}

const PAUSE_REASON_LABELS: Record<string, string> = {
  unattended: "Nobody was watching",
  lost: "Holt restarted",
};

const END_REASON_LABELS: Record<string, string> = {
  stopped: "Stopped",
  attach_timeout: "Never opened",
  unattended: "Stopped, nobody was watching",
  start_failed: "The agent did not start",
  lost: "Cut off when Holt restarted",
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
  session: Pick<SessionDto, "status" | "exit_code" | "end_reason" | "can_continue">,
): string | null {
  if (isPaused(session)) return PAUSE_REASON_LABELS[session.end_reason ?? ""] ?? null;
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
