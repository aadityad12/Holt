/**
 * Phone notifications through the ntfy server on this box.
 *
 * A message says that something needs the owner and which session it is, and
 * nothing else: never the issue's title, summary or briefing, and never what
 * the agent wrote. The fixed texts below are the whole vocabulary. Tapping the
 * notification opens the session in the web app (`Click`).
 *
 * Sending is best effort. A failure is logged (redacted) and returned, and
 * nothing that called `notify` waits for ntfy or fails because of it.
 */
import {
  LIMIT_PROVIDER_NAMES,
  LIMIT_WINDOW_NAMES,
  type LimitProvider,
  type LimitWindow,
  type PauseReason,
} from "@holt/shared";
import { scrubName } from "../chat/sanitize.js";
import { bearerAuthorization, ntfyUrl, type FetchLike, type Secret } from "../credentials.js";

export const NOTIFICATION_KINDS = [
  "waiting",
  "approval",
  "finished",
  "send_failed",
  "unattended",
  "paused",
  "disk_full",
  "work_ended",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** How soon the same kind may be sent again for the same session. */
export const SESSION_KIND_INTERVAL_MS = 60_000;
/** Routine session notifications (`waiting`, `finished`) that may be sent in one hour. */
export const MAX_PER_HOUR = 30;
/** Subscription alerts have their own hourly budget. Each threshold also has a durable claim. */
export const MAX_LIMIT_ALERTS_PER_HOUR = 30;
/**
 * Notifications of requests for approval have a budget of their own, so a session that asks
 * a lot (or an agent that hammers the permission route) can never use up the `waiting` and
 * `finished` ones of the others, and they can never use up this one for long: a session may
 * push `APPROVAL_SESSION_BURST` of them in `APPROVAL_SESSION_WINDOW_MS`, the box
 * `MAX_APPROVALS_PER_HOUR`. A request over a limit is still on the owner's screen.
 */
export const MAX_APPROVALS_PER_HOUR = 60;
export const APPROVAL_SESSION_BURST = 3;
export const APPROVAL_SESSION_WINDOW_MS = 60_000;
/** Critical alerts exempt from the hourly routine cap so routine pushes never starve them. */
export const CRITICAL_NOTIFICATION_KINDS: ReadonlySet<NotificationKind> = new Set([
  "unattended",
  "paused",
  "disk_full",
  "send_failed",
]);
const HOUR_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 5_000;
const utcWeekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

interface Template {
  title: string;
  priority: "default" | "high" | "urgent";
  tags: string;
  text: (key: string | undefined, tool: string | undefined, work: WorkState) => string;
}

/** What is said of unattended work: a reason of Holt's own, or numbers. */
interface WorkState {
  paused?: PauseReason;
  progress?: { minutes: number; steps: number | undefined; left_percent: number | undefined };
}

const PAUSED_BECAUSE: Readonly<Record<PauseReason, string>> = {
  approval: "nobody answered the request for approval",
  quota: "the subscription is close to its limit",
  time: "nobody watched, and the quota is not known",
  restart: "Holt restarted",
};

function progressText({ progress }: WorkState): string {
  if (progress === undefined) return "";
  const hours = Math.floor(progress.minutes / 60);
  return [
    ` for ${hours} hour${hours === 1 ? "" : "s"} without you`,
    ...(progress.steps === undefined ? [] : [`${progress.steps} steps`]),
    ...(progress.left_percent === undefined
      ? []
      : [`${Math.floor(progress.left_percent)}% of the quota left`]),
  ].join(", ");
}

/** Every header value is plain ASCII (HTTP headers are not UTF-8). */
const TEMPLATES: Readonly<Record<NotificationKind, Template>> = {
  waiting: {
    title: "Holt: needs you",
    priority: "high",
    tags: "hourglass_flowing_sand",
    text: (key) =>
      key === undefined ? "Session waiting for you" : `Session waiting for you (${key})`,
  },
  // The tool's name and the project, and nothing of what the agent asked for.
  approval: {
    title: "Approval needed",
    priority: "high",
    tags: "raised_hand",
    text: (key, tool) =>
      `${tool === undefined || tool === "" ? "A tool" : tool}${key === undefined ? "" : ` in ${key}`}`,
  },
  finished: {
    title: "Holt: finished",
    priority: "default",
    tags: "white_check_mark",
    text: () => "Session finished",
  },
  send_failed: {
    title: "Holt: send failed",
    priority: "high",
    tags: "warning",
    text: () => "Send failed",
  },
  unattended: {
    title: "Holt: still working",
    priority: "high",
    tags: "stopwatch",
    text: (key, _tool, work) =>
      `${key === undefined ? "A session works" : `${key} works`}${progressText(work)}`,
  },
  paused: {
    title: "Holt: work paused",
    priority: "high",
    tags: "pause_button",
    text: (key, _tool, { paused }) =>
      `${key ?? "A chat"} is paused${paused === undefined ? "" : `: ${PAUSED_BECAUSE[paused]}`}`,
  },
  // Never the command: the agent wrote it. And never "succeeded": nobody knows that.
  work_ended: {
    title: "Holt: work ended",
    priority: "default",
    tags: "checkered_flag",
    text: (key) =>
      key === undefined ? "A command a chat left running ended" : `A command ended (${key})`,
  },
  disk_full: {
    title: "Holt: disk almost full",
    priority: "urgent",
    tags: "floppy_disk",
    text: () => "Disk almost full",
  },
};

/** The text a notification of `kind` carries. Exported for the tests of what may be sent. */
export function notificationText(
  kind: NotificationKind,
  key?: string,
  tool?: string,
  work: WorkState = {},
): string {
  return TEMPLATES[kind].text(key, tool, work);
}

/**
 * A tool's name as plain short text: nothing but what a name is made of, and nothing that
 * looks like a credential (the agent chooses the name; the caller cleans it too).
 */
function plainTool(tool: string): string {
  return scrubName(tool)
    .replace(/[^A-Za-z0-9_.:-]/g, "?")
    .slice(0, 60);
}

export interface NotifyRequest extends WorkState {
  kind: NotificationKind;
  /** The session it is about; the click opens it. Absent for the box's own warnings. */
  sessionId?: string;
  /** `owner/repo#number` of the session, named in the "waiting" text. Nothing else about the item is sent. */
  key?: string;
  /**
   * The request of an `approval` notification. Only the tool's name is ever sent. A tap opens
   * the request where it is answered: the chat, or the session's page for a terminal.
   */
  approval?: { id: string; tool: string; source: "chat" | "terminal" };
  /** The session is a chat: a tap on a message about its work opens it there. */
  chat?: boolean;
}

export interface LimitNotification {
  provider: LimitProvider;
  window: LimitWindow;
  used_percent: number;
  resets_at: number;
}

export type NotifyOutcome =
  /** ntfy accepted it. */
  | "sent"
  /** Tried, and ntfy did not take it. */
  | "failed"
  /** The same kind was sent for this session less than a minute ago. */
  | "throttled"
  /** Over the hourly limit. Counted, never sent. */
  | "dropped"
  /** No topic or no token: nothing to send with. */
  | "disabled";

export interface NotifierStats {
  sent: number;
  failed: number;
  throttled: number;
  dropped: number;
}

export interface NtfyNotifierOptions {
  /** `ntfy.base_url` from the config. */
  baseUrl: string;
  /** `ntfy.topic` from the config. Empty turns notifications off. */
  topic: string;
  /** `public_origin` from the config, for the `Click` address. */
  publicOrigin: string;
  /** The write-only ntfy token. Without it, notifications are off. */
  token: Secret | undefined;
  logger: {
    warn: (fields: object, message: string) => void;
    debug?: (fields: object, message: string) => void;
  };
  fetchFn?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export class NtfyNotifier {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  /** When each (kind, session) was last sent. */
  private readonly lastSent = new Map<string, number>();
  /** When the notifications of the last hour were sent. */
  private sentAt: number[] = [];
  /** When the approval notifications of the last hour were sent. */
  private approvalSentAt: number[] = [];
  private limitSentAt: number[] = [];
  /** When each session's approval notifications of the last window were sent. */
  private readonly approvalBySession = new Map<string, number[]>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly counts: NotifierStats = { sent: 0, failed: 0, throttled: 0, dropped: 0 };

  constructor(private readonly options: NtfyNotifierOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.options.topic !== "" && this.options.token !== undefined;
  }

  stats(): Readonly<NotifierStats> {
    return { ...this.counts };
  }

  /** Resolves once every notification started so far has been answered or has failed. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  /** Sends in the background: the caller does not wait and cannot fail. */
  notifyInBackground(request: NotifyRequest): void {
    void this.notify(request);
  }

  /** Never rejects. */
  notify(request: NotifyRequest): Promise<NotifyOutcome> {
    return this.track(this.send(request), request.kind);
  }

  notifyLimit(snapshot: LimitNotification): Promise<NotifyOutcome> {
    return this.track(this.sendLimit(snapshot), "subscription_limit");
  }

  private track(
    pending: Promise<NotifyOutcome>,
    kind: NotificationKind | "subscription_limit",
  ): Promise<NotifyOutcome> {
    const work = pending.catch((error: unknown): NotifyOutcome => {
      this.counts.failed += 1;
      this.options.logger.warn({ err: error, kind }, "a notification could not be sent");
      return "failed";
    });
    this.pending.add(work);
    void work.finally(() => {
      this.pending.delete(work);
    });
    return work;
  }

  /** The limits. Returns a refund callback when admitted, or a refusal outcome. */
  private admit(request: NotifyRequest): { outcome: NotifyOutcome } | { refund: () => void } {
    const now = this.now();
    // Each request is its own: two requests in a minute are two notifications.
    const slot = `${request.kind}:${request.sessionId ?? ""}:${request.approval?.id ?? ""}`;
    const last = this.lastSent.get(slot);
    if (last !== undefined && now - last < SESSION_KIND_INTERVAL_MS) {
      this.counts.throttled += 1;
      return { outcome: "throttled" };
    }
    const critical = CRITICAL_NOTIFICATION_KINDS.has(request.kind);
    if (request.kind === "approval") return this.admitApproval(request, now, slot);
    this.sentAt = this.sentAt.filter((at) => now - at < HOUR_MS);
    if (!critical && this.sentAt.length >= MAX_PER_HOUR) {
      this.counts.dropped += 1;
      this.options.logger.warn(
        { kind: request.kind, dropped: this.counts.dropped, limit: MAX_PER_HOUR },
        "a notification was dropped: the hourly limit is reached",
      );
      return { outcome: "dropped" };
    }
    for (const [name, at] of this.lastSent) {
      if (now - at >= SESSION_KIND_INTERVAL_MS) {
        this.lastSent.delete(name);
      }
    }
    const prevLast = this.lastSent.get(slot);
    this.lastSent.set(slot, now);
    if (!critical) {
      this.sentAt.push(now);
    }
    return {
      refund: () => {
        if (this.lastSent.get(slot) === now) {
          if (prevLast === undefined) this.lastSent.delete(slot);
          else this.lastSent.set(slot, prevLast);
        }
        if (!critical) {
          const idx = this.sentAt.lastIndexOf(now);
          if (idx !== -1) this.sentAt.splice(idx, 1);
        }
      },
    };
  }

  /** The limits of an approval notification: its own, apart from the routine ones. */
  private admitApproval(
    request: NotifyRequest,
    now: number,
    slot: string,
  ): { outcome: NotifyOutcome } | { refund: () => void } {
    const session = request.sessionId ?? "";
    const recent = (this.approvalBySession.get(session) ?? []).filter(
      (at) => now - at < APPROVAL_SESSION_WINDOW_MS,
    );
    if (recent.length >= APPROVAL_SESSION_BURST) {
      this.approvalBySession.set(session, recent);
      this.counts.throttled += 1;
      return { outcome: "throttled" };
    }
    this.approvalSentAt = this.approvalSentAt.filter((at) => now - at < HOUR_MS);
    if (this.approvalSentAt.length >= MAX_APPROVALS_PER_HOUR) {
      this.counts.dropped += 1;
      this.options.logger.warn(
        { kind: request.kind, dropped: this.counts.dropped, limit: MAX_APPROVALS_PER_HOUR },
        "a notification was dropped: the hourly limit for approvals is reached",
      );
      return { outcome: "dropped" };
    }
    for (const [name, at] of this.lastSent) {
      if (now - at >= SESSION_KIND_INTERVAL_MS) this.lastSent.delete(name);
    }
    for (const [id, times] of this.approvalBySession) {
      if (times.every((at) => now - at >= APPROVAL_SESSION_WINDOW_MS)) {
        this.approvalBySession.delete(id);
      }
    }
    const prevLast = this.lastSent.get(slot);
    this.lastSent.set(slot, now);
    this.approvalSentAt.push(now);
    recent.push(now);
    this.approvalBySession.set(session, recent);
    return {
      refund: () => {
        if (this.lastSent.get(slot) === now) {
          if (prevLast === undefined) this.lastSent.delete(slot);
          else this.lastSent.set(slot, prevLast);
        }
        const idx = this.approvalSentAt.lastIndexOf(now);
        if (idx !== -1) this.approvalSentAt.splice(idx, 1);
        const list = this.approvalBySession.get(session);
        if (list !== undefined) {
          const rIdx = list.lastIndexOf(now);
          if (rIdx !== -1) list.splice(rIdx, 1);
          if (list.length === 0) this.approvalBySession.delete(session);
        }
      },
    };
  }

  private async send(request: NotifyRequest): Promise<NotifyOutcome> {
    if (!this.enabled) return "disabled";
    const admission = this.admit(request);
    if ("outcome" in admission) {
      return admission.outcome;
    }
    const template = TEMPLATES[request.kind];
    const work =
      request.sessionId === undefined
        ? `${this.options.publicOrigin}/`
        : `${this.options.publicOrigin}/work/${encodeURIComponent(request.sessionId)}`;
    const page = request.chat === true ? `${work}/chat` : work;
    const click =
      request.approval === undefined || request.sessionId === undefined
        ? page
        : `${work}${request.approval.source === "chat" ? "/chat" : ""}#approval-${encodeURIComponent(request.approval.id)}`;
    const outcome = await this.deliver(
      request.kind,
      template,
      click,
      template.text(
        request.key,
        request.approval === undefined ? undefined : plainTool(request.approval.tool),
        request,
      ),
      // It only opens the page, which asks. Nothing in an alert can stop work by itself.
      request.kind === "unattended" ? `view, Stop, ${page}#stop` : undefined,
    );
    if (outcome === "failed") admission.refund();
    return outcome;
  }

  private async sendLimit(snapshot: LimitNotification): Promise<NotifyOutcome> {
    if (!this.enabled) return "disabled";
    const now = this.now();
    this.limitSentAt = this.limitSentAt.filter((at) => now - at < HOUR_MS);
    if (this.limitSentAt.length >= MAX_LIMIT_ALERTS_PER_HOUR) {
      this.counts.dropped += 1;
      this.options.logger.warn(
        { kind: "subscription_limit", limit: MAX_LIMIT_ALERTS_PER_HOUR },
        "a notification was dropped: the hourly limit for subscription alerts is reached",
      );
      return "dropped";
    }
    this.limitSentAt.push(now);
    const reset = new Date(snapshot.resets_at * 1_000);
    const time = reset.toISOString().slice(11, 16);
    const weekday = snapshot.window === "7d" ? `${utcWeekday.format(reset)} ` : "";
    const provider = LIMIT_PROVIDER_NAMES[snapshot.provider];
    const window = LIMIT_WINDOW_NAMES[snapshot.window];
    const percent = String(Number(snapshot.used_percent.toFixed(2)));
    const outcome = await this.deliver(
      "subscription_limit",
      { title: "Subscription limit", priority: "default", tags: "bar_chart" },
      `${this.options.publicOrigin}/usage/limits`,
      `${provider} ${window} window at ${percent}%, resets ${weekday}${time} UTC`,
    );
    if (outcome === "failed") {
      const idx = this.limitSentAt.lastIndexOf(now);
      if (idx !== -1) this.limitSentAt.splice(idx, 1);
    }
    return outcome;
  }

  private async deliver(
    kind: NotificationKind | "subscription_limit",
    template: Pick<Template, "title" | "priority" | "tags">,
    click: string,
    body: string,
    actions?: string,
  ): Promise<NotifyOutcome> {
    const { token, topic } = this.options;
    if (token === undefined || topic === "") return "disabled";
    try {
      const response = await this.fetchFn(
        ntfyUrl(this.options.baseUrl, `/${encodeURIComponent(topic)}`),
        {
          method: "POST",
          headers: {
            Authorization: bearerAuthorization(token),
            "Content-Type": "text/plain; charset=utf-8",
            "User-Agent": "holt",
            Title: template.title,
            Priority: template.priority,
            Tags: template.tags,
            Click: click,
            ...(actions === undefined ? {} : { Actions: actions }),
          },
          body,
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(this.options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        },
      );
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 200) {
        this.counts.failed += 1;
        this.options.logger.warn(
          { kind, status: response.status },
          "ntfy did not accept a notification",
        );
        return "failed";
      }
      this.counts.sent += 1;
      return "sent";
    } catch (error) {
      this.counts.failed += 1;
      this.options.logger.warn({ err: error, kind }, "ntfy could not be reached");
      return "failed";
    }
  }
}
