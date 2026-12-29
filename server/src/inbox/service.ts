import {
  INBOX_NOTE_MAX_CHARS,
  INBOX_TEXT_MAX_CHARS,
  extractFirstHttpUrl,
  safeHttpUrl,
  type InboxCounts,
  type InboxCreateParsed,
  type InboxEntry,
  type InboxEntryStatus,
  type InboxListResponse,
  type InboxSummaryError,
  type InboxUpdateRequest,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import { scrub } from "../chat/sanitize.js";
import type { Db } from "../db.js";
import { DocumentRunError, type DocumentSessions } from "../sessions/private-documents.js";
import { InboxStore } from "./store.js";
import {
  buildSummaryDocumentInput,
  INBOX_SUMMARY_TIMEOUT_MS,
  parseSummaryOutput,
  SummaryParseError,
} from "./summarize.js";

export interface InboxServiceOptions {
  db: Db;
  sessions: DocumentSessions;
  audit: AuditFn;
  now?: () => number;
  summaryTimeoutMs?: number;
}

export type RetrySummaryError = "not_found" | "in_progress" | "provider_unavailable" | "busy";

export class InboxService {
  private readonly store: InboxStore;
  private readonly now: () => number;
  private readonly summaryTimeoutMs: number;
  private readonly queue: { id: string; peer: string }[] = [];
  private readonly queued = new Set<string>();
  private processing = false;
  private closed = false;
  private activeJob: Promise<void> | undefined;

  static open(options: InboxServiceOptions): InboxService | undefined {
    const migrated = options.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_items'")
      .get();
    return migrated === undefined ? undefined : new InboxService(options);
  }

  private constructor(private readonly options: InboxServiceOptions) {
    this.store = new InboxStore(options.db);
    this.now = options.now ?? Date.now;
    this.summaryTimeoutMs = options.summaryTimeoutMs ?? INBOX_SUMMARY_TIMEOUT_MS;
    // Previous runs cannot resume after a restart; leave them retryable without auto-retrying.
    this.store.interruptPending(this.now());
  }

  async drain(): Promise<void> {
    this.closed = true;
    const dropped = this.queue.splice(0);
    this.queued.clear();
    const ts = this.now();
    for (const entry of dropped) {
      this.store.markSummaryFailed(entry.id, "failed", "interrupted", ts);
    }
    if (this.activeJob !== undefined) {
      await Promise.allSettled([this.activeJob]);
    }
  }

  unhandledCount(): number {
    return this.store.counts(this.now()).new;
  }

  counts(): InboxCounts {
    return this.store.counts(this.now());
  }

  list(status?: InboxEntryStatus): InboxListResponse {
    const ts = this.now();
    const items = this.store.list(status, ts);
    const counts = this.store.counts(ts);
    return {
      items,
      counts,
      summarizer_available: this.options.sessions.providers().length > 0,
    };
  }

  get(id: string): InboxEntry | undefined {
    return this.store.get(id, this.now());
  }

  create(
    input: InboxCreateParsed,
    peer: string,
  ): { ok: true; item: InboxEntry; counts: InboxCounts } | { ok: false; error: "invalid_item" } {
    const cleanText = scrub(input.text).trim().slice(0, INBOX_TEXT_MAX_CHARS);
    if (cleanText === "") {
      return { ok: false, error: "invalid_item" };
    }
    const cleanNote = scrub(input.note).trim().slice(0, INBOX_NOTE_MAX_CHARS);
    let resolvedUrl: string | null;
    if (input.url !== undefined && input.url !== null && input.url !== "") {
      const checked = safeHttpUrl(scrub(input.url));
      if (checked === null) {
        return { ok: false, error: "invalid_item" };
      }
      resolvedUrl = checked.href;
    } else {
      resolvedUrl = extractFirstHttpUrl(cleanText);
    }

    const hasProvider = this.options.sessions.providers().length > 0;
    const ts = this.now();
    const item = this.store.create(
      {
        text: cleanText,
        note: cleanNote,
        url: resolvedUrl,
        summaryStatus: hasProvider ? "pending" : "unavailable",
        summaryError: hasProvider ? null : "unavailable",
      },
      ts,
    );
    this.audit("create", item.id, peer, "ok", {
      text_bytes: Buffer.byteLength(item.text),
      note_bytes: Buffer.byteLength(item.note),
      has_url: item.url !== null,
    });
    if (hasProvider) {
      this.enqueue(item.id, peer);
    }
    return { ok: true, item, counts: this.store.counts(ts) };
  }

  update(
    id: string,
    patch: InboxUpdateRequest,
    peer: string,
  ): { item: InboxEntry; counts: InboxCounts } | undefined {
    const ts = this.now();
    const cleanNote =
      patch.note === undefined
        ? undefined
        : scrub(patch.note).trim().slice(0, INBOX_NOTE_MAX_CHARS);
    const updated = this.store.update(
      id,
      {
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(cleanNote === undefined ? {} : { note: cleanNote }),
        ...(patch.chat_session_id === undefined ? {} : { chatSessionId: patch.chat_session_id }),
      },
      ts,
    );
    if (updated === undefined) return undefined;
    this.audit("update", id, peer, "ok", {
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(cleanNote === undefined ? {} : { note_bytes: Buffer.byteLength(cleanNote) }),
      ...(patch.chat_session_id === undefined
        ? {}
        : { has_chat_session: patch.chat_session_id !== null }),
    });
    return { item: updated, counts: this.store.counts(ts) };
  }

  remove(id: string, peer: string): { deleted: true; counts: InboxCounts } | undefined {
    if (this.queued.delete(id)) {
      const idx = this.queue.findIndex((entry) => entry.id === id);
      if (idx !== -1) this.queue.splice(idx, 1);
    }
    if (!this.store.remove(id)) return undefined;
    this.audit("delete", id, peer, "ok");
    return { deleted: true, counts: this.store.counts(this.now()) };
  }

  retrySummary(
    id: string,
    peer: string,
  ): { ok: true; item: InboxEntry } | { ok: false; error: RetrySummaryError } {
    const existing = this.store.get(id, this.now());
    if (existing === undefined) return { ok: false, error: "not_found" };
    if (this.options.sessions.providers().length === 0) {
      return { ok: false, error: "provider_unavailable" };
    }
    if (!this.options.sessions.hasCapacity()) {
      return { ok: false, error: "busy" };
    }
    const reset = this.store.resetSummaryForRetry(id, this.now());
    if (!reset.ok) {
      return { ok: false, error: reset.reason };
    }
    this.audit("summarize", id, peer, "ok");
    this.enqueue(id, peer);
    return { ok: true, item: reset.item };
  }

  private enqueue(id: string, peer: string): void {
    if (this.closed || this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push({ id, peer });
    if (!this.processing) {
      this.processing = true;
      // A database error must not take the server down: the item stays unfinished until a restart.
      this.activeJob = this.runQueue().catch(() => {
        this.processing = false;
      });
    }
  }

  private async runQueue(): Promise<void> {
    while (!this.closed && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry === undefined) break;
      this.queued.delete(entry.id);
      await this.summarizeOne(entry.id, entry.peer);
    }
    // In the same step as the last look at the queue, so an item added now starts a new run.
    this.processing = false;
  }

  private async summarizeOne(id: string, peer: string): Promise<void> {
    const provider = this.options.sessions.providers()[0];
    if (provider === undefined) {
      this.store.markSummaryFailed(id, "unavailable", "unavailable", this.now());
      this.audit("summary", id, peer, "error", { reason: "unavailable" });
      return;
    }
    const waitUntil = this.now() + 30_000;
    while (!this.options.sessions.hasCapacity()) {
      if (this.closed || this.now() >= waitUntil) {
        this.store.markSummaryFailed(id, "failed", "busy", this.now());
        this.audit("summary", id, peer, "error", { reason: "busy" });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const item = this.store.claimForSummary(id, this.now());
    if (item === undefined) return;

    let reason: InboxSummaryError = "provider";
    try {
      const input = buildSummaryDocumentInput(item);
      const raw = await this.options.sessions.run(provider, input, "inbox", {
        timeoutMs: this.summaryTimeoutMs,
      });
      reason = "parse";
      const parsed = parseSummaryOutput(raw);
      this.store.markSummaryReady(id, parsed, this.now());
      this.audit("summary", id, peer, "ok", { suggested_action: parsed.suggested_action });
    } catch (error) {
      if (error instanceof DocumentRunError) reason = error.reason;
      else if (error instanceof SummaryParseError) reason = "parse";
      this.store.markSummaryFailed(id, "failed", reason, this.now());
      this.audit("summary", id, peer, "error", { reason });
    }
  }

  private audit(
    action: string,
    target: string,
    peer: string,
    result: "ok" | "error" = "ok",
    detail?: Record<string, unknown>,
  ): void {
    this.options.audit({
      actor: "owner",
      action: `inbox.${action}`,
      target,
      peer,
      result,
      ...(detail === undefined ? {} : { detail }),
    });
  }
}
