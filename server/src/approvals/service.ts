/**
 * Approvals: an agent that must ask before it acts is paused until the owner answers.
 *
 * A request is stored (`approvals`), the owner's phone is told, and the agent waits.
 * Nothing here ever answers for the owner: a request that is not answered in
 * `timeoutMs` is denied, one whose runner or hook is gone is expired, and a request
 * that Holt lost track of stays unanswered. An answer is valid for one request of one
 * session, once. It knows nothing of what a session is about.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  APPROVAL_MESSAGE_MAX_CHARS,
  type ApprovalDto,
  type ApprovalSource,
  type DecideApprovalRequest,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { NotifyRequest } from "../notify/ntfy.js";
import { scrubName } from "../chat/sanitize.js";
import { redactText } from "../redact.js";
import { ApprovalStore, toDto, type ApprovalDisplay, type ApprovalRecord } from "./store.js";

/** What the agent is told when nobody answered in time. */
export const TIMED_OUT_MESSAGE = "Approval timed out";
/** What the agent of a chat hears then. Never a yes: the work pauses and it asks again. */
export const UNANSWERED_MESSAGE =
  "Nobody answered this request in time, so Holt pauses the work here. Do not work around it. Ask again when the work goes on.";
const DENIED_MESSAGE = "Denied by the owner";
/** How long a terminal session's hook waits for an answer before the terminal's own prompt takes over. */
export const TERMINAL_WAIT_MS = 5 * 60 * 1000;
/** Requests of one session that may wait at once; more are denied unasked. */
export const MAX_PENDING_PER_SESSION = 20;
/**
 * Hooks of terminal sessions that wait for an answer at once. A waiting hook holds one
 * connection of the agent socket (32 in all), so these stay well below it: the `Activity`,
 * `Notification` and `Stop` hooks of every session must always find a free one. A request
 * over either limit is not kept and the hook says nothing, so the terminal asks as it always did.
 */
export const MAX_TERMINAL_WAITERS_PER_SESSION = 2;
export const MAX_TERMINAL_WAITERS = 12;
const MAX_TOOL_CHARS = 100;

export interface ApprovalAnswer {
  allow: boolean;
  message: string | undefined;
  /** Nobody answered in time: the chat pauses its work (chat/service.ts). */
  timedOut?: true;
}

export interface ApprovalContext {
  /** `owner:<device label>`. */
  actor: string;
  device: string;
  peer: string;
}

export type DecideOutcome =
  | { ok: true; approval: ApprovalDto }
  | { ok: false; status: 404 | 409 | 410 | 502 | 503; error: string; approval?: ApprovalDto };

export type TerminalAnswer = { decision: "allow" | "deny" | "none"; message?: string };

export interface OpenRequest {
  sessionId: string;
  /** The id the agent's program gave the request: unique within the session. */
  requestId: string;
  source: ApprovalSource;
  tool: string;
  /** Already cleaned of credentials and cut. */
  summary: string;
  /** What the card shows. `truncated`: some of it was cut, so the request cannot be approved. */
  display: ApprovalDisplay;
  guardWarning: boolean;
}

export type OpenOutcome =
  | { ok: true; approval: ApprovalRecord; created: boolean }
  | { ok: false; reason: "too_many" | "failed" };

export interface ApprovalServiceOptions {
  db: Db;
  audit: AuditFn;
  /** Tells the owner. Never awaited. */
  notify: (request: NotifyRequest) => void;
  /** The project of a session, for the notification (`owner/repo#number`). */
  keyOf: (sessionId: string) => string | undefined;
  /**
   * Hands the owner's answer to the chat runner of a session. False when no runner is
   * alive to take it. Only chat requests use it.
   */
  respond: (approval: ApprovalRecord, answer: ApprovalAnswer) => boolean;
  /**
   * "Allow and stop asking": keeps and records Full access for the chat of a request. Called in
   * the transaction of the answer. The function it returns tells the runner and the viewers,
   * once that is committed; undefined when the chat may not have the level.
   */
  stopAsking: (approval: ApprovalRecord, context: ApprovalContext) => (() => void) | undefined;
  /** Whether a runner is alive to take an answer. */
  canRespond: (approval: ApprovalRecord) => boolean;
  /** A request was made, answered or expired: tell the viewers of its session. */
  changed: (approval: ApprovalRecord) => void;
  /** How long a request waits for the owner. */
  timeoutMs: number;
  now?: () => number;
  /** Tests only: ids made by this. */
  newId?: () => string;
  logger?: { warn: (fields: object, message: string) => void };
}

interface Waiter {
  sessionId: string;
  resolve: (answer: TerminalAnswer) => void;
}

interface Resumption {
  approvalId: string;
  tool: string;
  decision: "approve" | "deny";
  receivedAt: number;
  dispatchMs: number;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const plain = (text: string, max: number): string =>
  text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);

// Matching control characters is the point of this pattern.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** The owner's note: no credential, no control character, short. */
function cleanNote(message: string): string {
  const text = redactText(message).replace(CONTROL_CHARACTERS, " ").trim();
  return Array.from(text).slice(0, APPROVAL_MESSAGE_MAX_CHARS).join("");
}

export class ApprovalService {
  private readonly store: ApprovalStore;
  private readonly now: () => number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly waiters = new Map<string, Waiter>();
  /** The answer each session's agent has been given and has not yet acted on. */
  private readonly resuming = new Map<string, Resumption>();
  private closed = false;

  constructor(private readonly options: ApprovalServiceOptions) {
    this.store = new ApprovalStore(options.db);
    this.now = options.now ?? Date.now;
  }

  private iso(at = this.now()): string {
    return new Date(at).toISOString();
  }

  /** The approvals of a session as the owner's browser sees them, the overdue ones expired first. */
  list(sessionId: string): ApprovalDto[] {
    this.sweep();
    return this.store.list(sessionId).map(toDto);
  }

  get(id: string): ApprovalRecord | undefined {
    return this.store.get(id);
  }

  deleteSession(sessionId: string): void {
    this.store.deleteSession(sessionId);
  }

  // --- a request ------------------------------------------------------------

  /** Stores a request, arms its timer and tells the owner's phone. The same request twice is one. */
  open(request: OpenRequest): OpenOutcome {
    // Holt is stopping: the database is about to close and nobody is left to answer.
    if (this.closed) return { ok: false, reason: "failed" };
    const existing = this.store.byRequest(request.sessionId, request.requestId);
    if (existing !== undefined) return { ok: true, approval: existing, created: false };
    // Requests that ran out of time do not count against the limits.
    this.sweep();
    if (request.source === "terminal" && !this.canWait(request.sessionId)) {
      return { ok: false, reason: "too_many" };
    }
    if (this.store.pending(request.sessionId).length >= MAX_PENDING_PER_SESSION) {
      return { ok: false, reason: "too_many" };
    }
    const nowMs = this.now();
    const wait =
      request.source === "terminal"
        ? Math.min(this.options.timeoutMs, TERMINAL_WAIT_MS)
        : this.options.timeoutMs;
    const id = this.options.newId?.() ?? `apr_${randomBytes(12).toString("hex")}`;
    // The agent names its tool: nothing that looks like a credential is kept or sent on.
    const tool = plain(scrubName(request.tool), MAX_TOOL_CHARS);
    try {
      this.store.insert({
        id,
        session_id: request.sessionId,
        request_id: request.requestId,
        source: request.source,
        tool,
        summary: request.summary,
        display: request.display,
        input_hash: sha256(request.summary),
        guard_warning: request.guardWarning,
        created_at: this.iso(nowMs),
        expires_at: this.iso(nowMs + wait),
      });
    } catch (error) {
      this.options.logger?.warn(
        { session_id: request.sessionId, error: redactText(plain(String(error), 200)) },
        "an approval could not be stored",
      );
      return { ok: false, reason: "failed" };
    }
    const approval = this.store.get(id);
    if (approval === undefined) return { ok: false, reason: "failed" };
    this.arm(approval);
    this.options.audit({
      actor: "agent",
      action: "approval.requested",
      target: approval.session_id,
      result: "ok",
      // The tool and a hash of its cleaned input: never the input.
      detail: {
        approval_id: approval.id,
        session_id: approval.session_id,
        tool: approval.tool,
        input_sha256: approval.input_hash,
        source: approval.source,
        guard_warning: approval.guard_warning,
      },
    });
    this.options.changed(approval);
    // Always sent, even with the session open in a browser: a phone that is locked
    // or in another app still has a socket open for a while. The text names the tool
    // and the project and nothing the agent asked for.
    const key = this.options.keyOf(approval.session_id);
    this.options.notify({
      kind: "approval",
      sessionId: approval.session_id,
      ...(key === undefined ? {} : { key }),
      approval: { id: approval.id, tool: approval.tool, source: approval.source },
    });
    return { ok: true, approval, created: true };
  }

  // --- the owner's answer ---------------------------------------------------

  decide(id: string, body: DecideApprovalRequest, context: ApprovalContext): DecideOutcome {
    const receivedAt = this.now();
    const approval = this.store.get(id);
    // An id of another session is as unknown as one that never existed.
    if (
      approval === undefined ||
      (body.sessionId !== undefined && body.sessionId !== approval.session_id)
    ) {
      this.refuse(
        approval === undefined ? undefined : approval.id,
        approval?.session_id,
        "unknown",
        context,
      );
      return { ok: false, status: 404, error: "no such approval" };
    }
    if (approval.status === "approved" || approval.status === "denied") {
      this.refuse(approval.id, approval.session_id, "already_decided", context);
      return { ok: false, status: 409, error: "already decided", approval: toDto(approval) };
    }
    if (approval.status === "expired") {
      this.refuse(approval.id, approval.session_id, "expired", context);
      return { ok: false, status: 410, error: "expired", approval: toDto(approval) };
    }
    if (receivedAt >= Date.parse(approval.expires_at)) {
      const expired = this.expireOne(approval, TIMED_OUT_MESSAGE, true);
      this.refuse(approval.id, approval.session_id, "expired", context);
      return { ok: false, status: 410, error: "expired", approval: toDto(expired) };
    }
    const waiting =
      approval.source === "terminal"
        ? this.waiters.has(approval.id)
        : this.options.canRespond(approval);
    if (!waiting) {
      // Nobody is there to hear the answer: the agent is gone, so the request is over.
      const expired = this.expireOne(approval, "The agent is no longer waiting", false);
      this.refuse(approval.id, approval.session_id, "agent_gone", context);
      return { ok: false, status: 410, error: "expired", approval: toDto(expired) };
    }
    const allow = body.decision === "approve";
    if (allow && approval.display.truncated === true) {
      this.refuse(approval.id, approval.session_id, "truncated", context);
      return {
        ok: false,
        status: 409,
        error: "truncated request cannot be approved",
        approval: toDto(approval),
      };
    }
    const stopAsking = allow && body.stop_asking === true;
    const cannotStop: DecideOutcome = {
      ok: false,
      status: 409,
      error: "this answer cannot switch the chat to Full access",
      approval: toDto(approval),
    };
    if (stopAsking && approval.display.full_runs !== true) {
      this.refuse(approval.id, approval.session_id, "stop_asking", context);
      return cannotStop;
    }
    const note = !allow && body.message !== undefined ? cleanNote(body.message) : "";
    const message = note === "" ? undefined : note;
    const decidedAt = receivedAt;
    let claimed = false;
    let refused = false;
    let applyFullAccess: (() => void) | undefined;
    try {
      this.options.db
        .transaction(() => {
          claimed = this.store.decide(
            approval.id,
            allow ? "approved" : "denied",
            this.iso(decidedAt),
            context.device,
            message ?? null,
          );
          if (!claimed) return;
          // The answer and its record stand or fall together.
          const written = this.options.audit({
            actor: context.actor,
            peer: context.peer,
            action: "approval.decided",
            target: approval.session_id,
            result: "ok",
            detail: {
              approval_id: approval.id,
              session_id: approval.session_id,
              tool: approval.tool,
              input_sha256: approval.input_hash,
              decision: body.decision,
              device: context.device,
              source: approval.source,
              time_to_decide_ms: Math.max(0, decidedAt - Date.parse(approval.created_at)),
              guard_warning: approval.guard_warning,
            },
          });
          if (!written.ok) throw new Error("the audit log is not writable");
          if (!stopAsking) return;
          applyFullAccess = this.options.stopAsking(approval, context);
          refused = applyFullAccess === undefined;
          if (refused) throw new Error("the chat may not have Full access");
        })
        .immediate();
    } catch {
      if (refused) {
        this.refuse(approval.id, approval.session_id, "stop_asking", context);
        return cannotStop;
      }
      return { ok: false, status: 503, error: "audit log unavailable" };
    }
    if (!claimed) {
      const now = this.store.get(approval.id);
      const expired = now?.status === "expired";
      return {
        ok: false,
        status: expired ? 410 : 409,
        error: expired ? "expired" : "already decided",
        ...(now === undefined ? {} : { approval: toDto(now) }),
      };
    }
    this.disarm(approval.id);
    applyFullAccess?.();
    const delivered = this.deliver(approval, { allow, message });
    const dispatchMs = Math.max(0, this.now() - receivedAt);
    if (!delivered) {
      // Nobody heard the answer. It must not stand as an approval the agent never got.
      return this.undelivered(approval, body.decision, dispatchMs);
    }
    if (approval.source === "chat") {
      this.resuming.set(approval.session_id, {
        approvalId: approval.id,
        tool: approval.tool,
        decision: body.decision,
        receivedAt,
        dispatchMs,
      });
    } else {
      this.options.audit({
        actor: "system",
        action: "approval.resumed",
        target: approval.session_id,
        result: "ok",
        detail: {
          approval_id: approval.id,
          session_id: approval.session_id,
          tool: approval.tool,
          decision: body.decision,
          dispatch_ms: dispatchMs,
          resume_ms: dispatchMs,
          delivered: true,
        },
      });
    }
    const decided = this.store.get(approval.id) ?? approval;
    this.options.changed(decided);
    return { ok: true, approval: toDto(decided) };
  }

  /** An answer was recorded and then could not be handed over: say so and withdraw it. */
  private undelivered(
    approval: ApprovalRecord,
    decision: "approve" | "deny",
    dispatchMs: number,
  ): DecideOutcome {
    const at = this.now();
    this.store.voidAnswer(approval.id, this.iso(at), "The agent did not receive the answer");
    this.options.audit({
      actor: "system",
      action: "approval.resumed",
      target: approval.session_id,
      result: "error",
      detail: {
        approval_id: approval.id,
        session_id: approval.session_id,
        tool: approval.tool,
        decision,
        dispatch_ms: dispatchMs,
        resume_ms: null,
        delivered: false,
      },
    });
    const current = this.store.get(approval.id) ?? approval;
    this.options.changed(current);
    return { ok: false, status: 502, error: "not delivered", approval: toDto(current) };
  }

  private refuse(
    approvalId: string | undefined,
    sessionId: string | undefined,
    reason: string,
    context: ApprovalContext,
  ): void {
    this.options.audit({
      actor: context.actor,
      peer: context.peer,
      action: "approval.refused",
      ...(sessionId === undefined ? {} : { target: sessionId }),
      result: "refused",
      detail: {
        reason,
        ...(approvalId === undefined ? {} : { approval_id: approvalId }),
        ...(sessionId === undefined ? {} : { session_id: sessionId }),
      },
    });
  }

  private deliver(approval: ApprovalRecord, answer: ApprovalAnswer): boolean {
    if (approval.source === "terminal") {
      const waiter = this.waiters.get(approval.id);
      if (waiter === undefined) return false;
      this.waiters.delete(approval.id);
      waiter.resolve(
        answer.allow
          ? { decision: "allow" }
          : { decision: "deny", message: answer.message ?? DENIED_MESSAGE },
      );
      return true;
    }
    try {
      return this.options.respond(approval, answer);
    } catch (error) {
      this.options.logger?.warn(
        { session_id: approval.session_id, error: redactText(plain(String(error), 200)) },
        "an approval could not be passed to the agent",
      );
      return false;
    }
  }

  /** The agent of a session did something after being answered: that is how long it took. */
  noteAgentActivity(sessionId: string): void {
    const resumption = this.resuming.get(sessionId);
    if (resumption === undefined) return;
    this.resuming.delete(sessionId);
    this.options.audit({
      actor: "system",
      action: "approval.resumed",
      target: sessionId,
      result: "ok",
      detail: {
        approval_id: resumption.approvalId,
        session_id: sessionId,
        tool: resumption.tool,
        decision: resumption.decision,
        dispatch_ms: resumption.dispatchMs,
        resume_ms: Math.max(0, this.now() - resumption.receivedAt),
        delivered: true,
      },
    });
  }

  // --- time and endings -------------------------------------------------------

  private arm(approval: ApprovalRecord): void {
    this.disarm(approval.id);
    if (this.closed) return;
    const wait = Math.max(0, Date.parse(approval.expires_at) - this.now());
    const timer = setTimeout(
      () => {
        this.timers.delete(approval.id);
        try {
          this.sweep();
        } catch (error) {
          this.options.logger?.warn(
            { error: redactText(plain(String(error), 200)) },
            "approvals could not be expired",
          );
        }
      },
      Math.min(wait, 2 ** 31 - 1),
    );
    timer.unref();
    this.timers.set(approval.id, timer);
  }

  private disarm(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(id);
  }

  /** Closes every request that has waited too long, always as a no. */
  sweep(): void {
    const nowMs = this.now();
    for (const approval of this.store.pending()) {
      if (nowMs >= Date.parse(approval.expires_at))
        this.expireOne(approval, TIMED_OUT_MESSAGE, true);
      else if (!this.timers.has(approval.id)) this.arm(approval);
    }
  }

  /**
   * Ends a request nobody answered. `answerAgent`: a chat runner that is still alive is
   * told no, so it does not wait for ever.
   */
  private expireOne(approval: ApprovalRecord, note: string, answerAgent: boolean): ApprovalRecord {
    this.disarm(approval.id);
    const at = this.now();
    if (!this.store.expire(approval.id, this.iso(at), note)) {
      return this.store.get(approval.id) ?? approval;
    }
    if (answerAgent) {
      if (approval.source === "terminal") {
        const waiter = this.waiters.get(approval.id);
        this.waiters.delete(approval.id);
        // The terminal's own prompt takes over: the hook says nothing.
        waiter?.resolve({ decision: "none" });
      } else {
        this.deliver(approval, { allow: false, message: UNANSWERED_MESSAGE, timedOut: true });
      }
    } else {
      const waiter = this.waiters.get(approval.id);
      this.waiters.delete(approval.id);
      waiter?.resolve({ decision: "none" });
    }
    this.options.audit({
      actor: "system",
      action: "approval.expired",
      target: approval.session_id,
      result: "ok",
      detail: {
        approval_id: approval.id,
        session_id: approval.session_id,
        tool: approval.tool,
        input_sha256: approval.input_hash,
        source: approval.source,
        reason: plain(note, 100),
        waited_ms: Math.max(0, at - Date.parse(approval.created_at)),
      },
    });
    const expired = this.store.get(approval.id) ?? approval;
    this.options.changed(expired);
    return expired;
  }

  /** The agent of a session is gone: what it asked can no longer be answered. */
  expireSession(sessionId: string, note: string, only?: (tool: string) => boolean): void {
    if (only === undefined) this.resuming.delete(sessionId);
    for (const approval of this.store.pending(sessionId))
      if (only === undefined || only(approval.tool)) this.expireOne(approval, note, false);
  }

  /**
   * The agent withdrew one request (it was cancelled): closed without an answer to the
   * agent, which no longer asks. Nothing happens for a request that was answered already.
   */
  expireRequest(sessionId: string, requestId: string, note: string): void {
    const approval = this.store.byRequest(sessionId, requestId);
    if (approval !== undefined && approval.status === "pending") {
      this.expireOne(approval, note, false);
    }
  }

  /** Holt started: no runner and no hook of an earlier run is left to hear an answer. */
  expireOrphans(note: string): void {
    for (const approval of this.store.pending()) this.expireOne(approval, note, false);
  }

  // --- the hook of a terminal session ---------------------------------------

  /** Whether one more hook of this session may wait: see MAX_TERMINAL_WAITERS. */
  private canWait(sessionId: string): boolean {
    if (this.waiters.size >= MAX_TERMINAL_WAITERS) return false;
    let mine = 0;
    for (const waiter of this.waiters.values()) if (waiter.sessionId === sessionId) mine += 1;
    return mine < MAX_TERMINAL_WAITERS_PER_SESSION;
  }

  /**
   * Waits for the owner's answer to a terminal request. Resolves with `none` when
   * the request expired or the hook stopped waiting (`signal`), and never with an
   * answer the owner did not give.
   */
  waitForDecision(approval: ApprovalRecord, signal?: AbortSignal): Promise<TerminalAnswer> {
    return new Promise<TerminalAnswer>((resolve) => {
      if (this.closed) {
        resolve({ decision: "none" });
        return;
      }
      const current = this.store.get(approval.id);
      if (current === undefined || current.status !== "pending") {
        resolve({ decision: "none" });
        return;
      }
      const onAbort = (): void => {
        // Holt is stopping: close() has answered every waiter, and the database may be shut.
        if (this.closed) return;
        // The hook went away: the terminal's prompt is what the owner has now.
        const waiting = this.store.get(approval.id);
        if (waiting !== undefined && waiting.status === "pending") {
          this.expireOne(waiting, "The terminal stopped waiting", false);
        }
        this.waiters.delete(approval.id);
        settle({ decision: "none" });
      };
      // Every way a wait ends comes through here, so the listener never outlives it.
      const settle = (answer: TerminalAnswer): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      this.waiters.set(approval.id, { sessionId: approval.session_id, resolve: settle });
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Holt is stopping. Every hook still waiting is answered `none` (the terminal's own prompt
   * takes over) so no request is left open for the database to close under, and nothing
   * new is kept or waited for.
   */
  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const waiting = [...this.waiters.values()];
    this.waiters.clear();
    for (const waiter of waiting) waiter.resolve({ decision: "none" });
  }
}
