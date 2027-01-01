import { isActiveSessionStatus, type SessionDto } from "@holt/shared";
import { useEffect, useState } from "react";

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

/** Where a chat or terminal stands, in the order of the lists: what waits for the owner first. */
const CHAT_STATES = ["waiting", "paused", "working", "ready", "ended"] as const;

export interface ChatState {
  state: (typeof CHAT_STATES)[number];
  label: string;
  /** Its colour, wherever it is shown. */
  kind: "warn" | "busy" | "ok" | "ended";
}

type StateOf = Pick<
  SessionDto,
  "status" | "agent_state" | "can_continue" | "end_reason" | "paused"
>;

/** The one answer to what a session does now, for every list and the chat's own header. */
export function chatState(session: StateOf): ChatState {
  const waiting = (label: string): ChatState => ({ state: "waiting", label, kind: "warn" });
  const working = (label: string): ChatState => ({ state: "working", label, kind: "busy" });
  if (session.paused != null) return { state: "paused", label: "Paused", kind: "warn" };
  if (!isActiveSessionStatus(session.status)) {
    return isPaused(session)
      ? { state: "ended", label: "Paused", kind: "warn" }
      : { state: "ended", label: isIdle(session) ? "Idle" : "Ended", kind: "ended" };
  }
  if (session.status === "pending_attach") return waiting("Waiting to be opened");
  switch (session.agent_state) {
    case "waiting":
      return waiting("Needs approval");
    case "working":
      return working("Working");
    case "idle":
      return { state: "ready", label: "Ready", kind: "ok" };
    case "starting":
      return working("Starting");
    default:
      // A terminal says less.
      return session.status === "waiting"
        ? waiting("Waiting for you")
        : working(session.status === "starting" ? "Starting" : "Running");
  }
}

export const byState = (a: StateOf, b: StateOf): number =>
  CHAT_STATES.indexOf(chatState(a).state) - CHAT_STATES.indexOf(chatState(b).state);

/** Holt lets such a chat rest by itself when its place is needed. */
export const canRest = (session: StateOf & Pick<SessionDto, "parent_id" | "work">): boolean =>
  session.parent_id == null && chatState(session).state === "ready" && !session.work?.length;

/** The agent does nothing more until the owner opens or answers it. */
export const waitsForOwner = ({ state }: Pick<ChatState, "state">): boolean =>
  state === "waiting" || state === "paused";

export const needsOwner = (session: StateOf): boolean => waitsForOwner(chatState(session));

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
