/**
 * What an agent event does: it moves the session's state, is kept (the last 200
 * per session), is recorded in the audit log by name, and may send a phone
 * notification. Claude Code's hooks are the source (deploy/files/holt-hook).
 *
 * The state follows these rules and no others:
 *
 *   Notification, PermissionRequest   the agent needs the owner: `waiting` (only `Notification`
 *                                     sends a phone notification from here)
 *   Stop                              the agent finished its turn and sits at its
 *                                     prompt: `waiting`. Claude Code runs `Stop`
 *                                     after every turn, not when the process ends, so
 *                                     it does not end the session. An agent that
 *                                     has really exited is found by the tmux poll
 *                                     (SessionManager.observe), which alone moves
 *                                     a session to `exited`.
 *   Activity                          the agent works again: `running`
 *
 * Only a session that is `starting`, `running` or `waiting` is moved. One that
 * ended keeps its state, and its token no longer works anyway.
 */
import { isSessionId } from "@holt/shared";
import { z } from "zod";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { NotificationKind, NotifyRequest } from "../notify/ntfy.js";
import { redactText } from "../redact.js";

export const AGENT_EVENTS = ["Notification", "PermissionRequest", "Stop", "Activity"] as const;
export type AgentEventName = (typeof AGENT_EVENTS)[number];

/** The most events kept for each session. */
export const MAX_EVENTS_PER_SESSION = 200;
/** The largest request body the agent socket reads. */
export const EVENT_BODY_LIMIT = 4096;
/** The longest message kept, in characters. */
export const MAX_MESSAGE_CHARS = 200;
/** How soon an unchanged `(sessionId, event)` writes another `hook.event` audit row. */
export const HOOK_AUDIT_INTERVAL_MS = 10_000;

export const agentEventSchema = z.strictObject({
  event: z.enum(AGENT_EVENTS, { error: "unknown event" }),
  session_id: z.string().refine(isSessionId, { error: "not a session id" }),
  message: z.string().max(MAX_MESSAGE_CHARS).optional(),
});

export type AgentEventRequest = z.infer<typeof agentEventSchema>;

/** What each event does to the state of a session, and what it tells the owner. */
const EFFECTS: Readonly<
  Record<AgentEventName, { status: "waiting" | "running"; notify?: NotificationKind }>
> = {
  Notification: { status: "waiting", notify: "waiting" },
  // The permission request is told separately (`POST /internal/permission-request`),
  // and that is what notifies: "Approval needed", with the tool and the project.
  PermissionRequest: { status: "waiting" },
  // Claude Code runs Stop after every turn while the process sits at its prompt.
  // A genuine exit is detected by SessionManager.observe and sends "finished".
  Stop: { status: "waiting", notify: "waiting" },
  Activity: { status: "running" },
};

const MOVABLE = "('starting', 'running', 'waiting')";

export type EventOutcome =
  { ok: true; status: string; changed: boolean } | { ok: false; reason: "inactive" };

interface SessionState {
  key: string | null;
  status: string;
}

/** A text safe to keep: no token-like value, no control characters, bounded. */
function storedMessage(message: string | undefined): string | null {
  if (message === undefined) {
    return null;
  }
  const plain = redactText(message)
    // Matching control characters is the point of this pattern.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .trim();
  return plain === "" ? null : Array.from(plain).slice(0, MAX_MESSAGE_CHARS).join("");
}

export interface AgentEventServiceOptions {
  db: Db;
  audit: AuditFn;
  /** Tells the owner. Never awaited: a failure to reach ntfy cannot hold up an event. */
  notify: (request: NotifyRequest) => void;
  /** True when at least one viewer is watching the session in the browser. */
  hasViewers?: (sessionId: string) => boolean;
  now?: () => number;
}

export class AgentEventService {
  private readonly now: () => number;
  /** When `hook.event` was last audited for each `${sessionId}:${event}`. */
  private readonly lastAudited = new Map<string, number>();

  constructor(private readonly options: AgentEventServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Applies an event of `sessionId`, whose token has been checked. The caller
   * has already made sure the request names that same session.
   */
  apply(sessionId: string, event: AgentEventName, rawMessage: string | undefined): EventOutcome {
    const effect = EFFECTS[event];
    const { db } = this.options;
    const nowMs = this.now();
    const received = new Date(nowMs).toISOString();
    const message = storedMessage(rawMessage);
    let key: string | undefined;
    const result = db
      .transaction((): EventOutcome => {
        const session = db
          .prepare(`SELECT key, status FROM agent_sessions WHERE id = ? AND status IN ${MOVABLE}`)
          .get(sessionId) as SessionState | undefined;
        if (session === undefined) {
          return { ok: false, reason: "inactive" };
        }
        const changed = session.status !== effect.status;
        if (changed) {
          db.prepare(
            `UPDATE agent_sessions SET status = ? WHERE id = ? AND status IN ${MOVABLE}`,
          ).run(effect.status, sessionId);
        }
        // An agent at work reports after every tool call; only the change from
        // waiting is worth a row, so the quiet ones do not push real events out.
        if (event !== "Activity" || changed) {
          db.prepare(
            "INSERT INTO agent_events (session_id, event, message, received_at) VALUES (?, ?, ?, ?)",
          ).run(sessionId, event, message, received);
          db.prepare(
            "DELETE FROM agent_events WHERE session_id = ? AND id NOT IN " +
              "(SELECT id FROM agent_events WHERE session_id = ? ORDER BY id DESC LIMIT ?)",
          ).run(sessionId, sessionId, MAX_EVENTS_PER_SESSION);
          const auditKey = `${sessionId}:${event}`;
          const lastAuditAt = this.lastAudited.get(auditKey);
          if (
            changed ||
            lastAuditAt === undefined ||
            nowMs - lastAuditAt >= HOOK_AUDIT_INTERVAL_MS
          ) {
            // The event's name and the session, nothing the agent wrote.
            this.options.audit({
              actor: "agent",
              action: "hook.event",
              target: sessionId,
              result: "ok",
              detail: { event, session_id: sessionId },
            });
            if (this.lastAudited.size > 256 && lastAuditAt === undefined) {
              for (const [k, at] of this.lastAudited) {
                if (nowMs - at >= HOOK_AUDIT_INTERVAL_MS) {
                  this.lastAudited.delete(k);
                }
              }
            }
            this.lastAudited.set(auditKey, nowMs);
          }
        }
        key = session.key ?? undefined;
        return { ok: true, status: effect.status, changed };
      })
      .immediate();
    if (
      result.ok &&
      effect.notify !== undefined &&
      !(this.options.hasViewers?.(sessionId) ?? false)
    ) {
      this.options.notify({
        kind: effect.notify,
        sessionId,
        ...(key === undefined ? {} : { key }),
      });
    }
    return result;
  }
}
