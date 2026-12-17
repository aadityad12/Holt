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
import { bearerAuthorization, ntfyUrl, type FetchLike, type Secret } from "../credentials.js";

export const NOTIFICATION_KINDS = [
  "waiting",
  "approval",
  "finished",
  "send_failed",
  "unattended_warning",
  "disk_full",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** How soon the same kind may be sent again for the same session. */
export const SESSION_KIND_INTERVAL_MS = 60_000;
/** Routine session notifications (`waiting`, `finished`) that may be sent in one hour. */
export const MAX_PER_HOUR = 30;
/** Critical alerts exempt from the hourly routine cap so routine pushes never starve them. */
export const CRITICAL_NOTIFICATION_KINDS: ReadonlySet<NotificationKind> = new Set([
  "unattended_warning",
  "disk_full",
  "send_failed",
]);
const HOUR_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 5_000;

interface Template {
  title: string;
  priority: "default" | "high" | "urgent";
  tags: string;
  text: (key: string | undefined, tool: string | undefined) => string;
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
  unattended_warning: {
    title: "Holt: stopping soon",
    priority: "high",
    tags: "stopwatch",
    text: () => "Unattended session will stop in 5 minutes",
  },
  disk_full: {
    title: "Holt: disk almost full",
    priority: "urgent",
    tags: "floppy_disk",
    text: () => "Disk almost full",
  },
};

/** The text a notification of `kind` carries. Exported for the tests of what may be sent. */
export function notificationText(kind: NotificationKind, key?: string, tool?: string): string {
  return TEMPLATES[kind].text(key, tool);
}

/** A tool's name as plain short text: nothing but what a name is made of. */
function plainTool(tool: string): string {
  return tool.replace(/[^A-Za-z0-9_.:-]/g, "?").slice(0, 60);
}

export interface NotifyRequest {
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
    const work = this.send(request).catch((error: unknown): NotifyOutcome => {
      this.counts.failed += 1;
      this.options.logger.warn(
        { err: error, kind: request.kind },
        "a notification could not be sent",
      );
      return "failed";
    });
    this.pending.add(work);
    void work.finally(() => {
      this.pending.delete(work);
    });
    return work;
  }

  /** The limits. True when the notification may be sent now, and then counts as sent. */
  private admit(request: NotifyRequest): NotifyOutcome | undefined {
    const now = this.now();
    // Each request is its own: two requests in a minute are two notifications.
    const slot = `${request.kind}:${request.sessionId ?? ""}:${request.approval?.id ?? ""}`;
    const last = this.lastSent.get(slot);
    if (last !== undefined && now - last < SESSION_KIND_INTERVAL_MS) {
      this.counts.throttled += 1;
      return "throttled";
    }
    const critical = CRITICAL_NOTIFICATION_KINDS.has(request.kind);
    this.sentAt = this.sentAt.filter((at) => now - at < HOUR_MS);
    if (!critical && this.sentAt.length >= MAX_PER_HOUR) {
      this.counts.dropped += 1;
      this.options.logger.warn(
        { kind: request.kind, dropped: this.counts.dropped, limit: MAX_PER_HOUR },
        "a notification was dropped: the hourly limit is reached",
      );
      return "dropped";
    }
    for (const [name, at] of this.lastSent) {
      if (now - at >= SESSION_KIND_INTERVAL_MS) {
        this.lastSent.delete(name);
      }
    }
    this.lastSent.set(slot, now);
    if (!critical) {
      this.sentAt.push(now);
    }
    return undefined;
  }

  private async send(request: NotifyRequest): Promise<NotifyOutcome> {
    const { token, topic } = this.options;
    if (topic === "" || token === undefined) {
      return "disabled";
    }
    const refused = this.admit(request);
    if (refused !== undefined) {
      return refused;
    }
    const template = TEMPLATES[request.kind];
    const work =
      request.sessionId === undefined
        ? `${this.options.publicOrigin}/`
        : `${this.options.publicOrigin}/work/${encodeURIComponent(request.sessionId)}`;
    const click =
      request.approval === undefined || request.sessionId === undefined
        ? work
        : `${work}${request.approval.source === "chat" ? "/chat" : ""}#approval-${encodeURIComponent(request.approval.id)}`;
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
          },
          body: template.text(
            request.key,
            request.approval === undefined ? undefined : plainTool(request.approval.tool),
          ),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(this.options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        },
      );
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 200) {
        this.counts.failed += 1;
        this.options.logger.warn(
          { kind: request.kind, status: response.status },
          "ntfy did not accept a notification",
        );
        return "failed";
      }
      this.counts.sent += 1;
      return "sent";
    } catch (error) {
      this.counts.failed += 1;
      this.options.logger.warn({ err: error, kind: request.kind }, "ntfy could not be reached");
      return "failed";
    }
  }
}
