/**
 * Owner Inbox: fast capture of links, ideas, papers, applications, and skills,
 * with short background summaries and one-tap actions.
 *
 * All item text, notes, and model-generated titles/summaries are untrusted data
 * and are rendered strictly as plain React text. Links are rendered only for
 * validated http/https URLs with `rel="noopener noreferrer"` showing the real host.
 */
import {
  buildInboxChatDraft,
  buildSharePrefill,
  INBOX_BODY_LIMIT,
  INBOX_NOTE_MAX_CHARS,
  INBOX_TEXT_MAX_CHARS,
  isLinkOnlyText,
  safeHttpUrl,
  type InboxCounts,
  type InboxEntry,
  type InboxEntryStatus,
  type InboxSuggestedAction,
  type InboxSummaryError,
} from "@holt/shared";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import {
  deleteInboxItem,
  fetchInbox,
  patchInboxItem,
  postInboxItem,
  postInboxSummarize,
} from "../api/inbox.js";
import { relativeTime } from "../relative-time.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { CloseIcon, SearchIcon } from "./icons.js";
import { ItemRow } from "./ItemRow.js";
import { LoadError } from "./LoadError.js";

const POLL_MS = 2_000;
const FALLBACK_TITLE_CHARS = 90;
const utf8Encoder = new TextEncoder();

function applierStateForItem(item: InboxEntry): {
  prefillLink?: string;
  prefillPosting?: string;
  inboxItemId: string;
} {
  const safeLink = safeHttpUrl(item.url);
  if (safeLink !== null && isLinkOnlyText(item.text, safeLink.href)) {
    return { prefillLink: safeLink.href, inboxItemId: item.id };
  }
  return { prefillPosting: item.text.trim(), inboxItemId: item.id };
}

const TABS: readonly { id: InboxEntryStatus; label: string; empty: string }[] = [
  { id: "new", label: "Inbox", empty: "Inbox is empty." },
  { id: "kept", label: "Kept", empty: "No kept items." },
  { id: "done", label: "Done", empty: "No done items." },
  { id: "archived", label: "Archived", empty: "No archived items." },
];

const ACTION_LABELS: Record<InboxSuggestedAction, string> = {
  chat: "Chat",
  idea: "Idea",
  apply: "Apply",
  paper: "Paper",
  skill: "Skill",
};

const SUMMARY_ERROR_LABELS: Record<InboxSummaryError, string> = {
  timeout: "Summary timed out.",
  cleanup_unconfirmed: "Summary could not be verified and was discarded.",
  parse: "Summary could not be read.",
  provider: "Summary failed.",
  too_large: "Item is too large to summarize.",
  interrupted: "Summary was interrupted.",
  busy: "Summarizer is busy while another session runs.",
  unavailable: "Summarizer is unavailable.",
};

function fallbackTitle(item: InboxEntry): string {
  const firstLine =
    item.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "") ?? item.text.trim();
  if (firstLine.length <= FALLBACK_TITLE_CHARS) return firstLine;
  return `${firstLine.slice(0, FALLBACK_TITLE_CHARS - 1).trimEnd()}…`;
}

function displayTitle(item: InboxEntry): string {
  if (item.summary_status === "ready" && item.summary_title) {
    return item.summary_title;
  }
  return fallbackTitle(item);
}

function summaryFailureMessage(item: InboxEntry): string {
  if (item.summary_error !== null) return SUMMARY_ERROR_LABELS[item.summary_error];
  return item.summary_status === "unavailable"
    ? SUMMARY_ERROR_LABELS.unavailable
    : SUMMARY_ERROR_LABELS.provider;
}

/** `query` is already trimmed and lower-cased. */
function matchesSearch(item: InboxEntry, query: string): boolean {
  return [displayTitle(item), item.text, item.note, item.url, item.summary_text].some(
    (field) => field?.toLowerCase().includes(query) === true,
  );
}

export interface InboxPageProps {
  applierEnabled?: boolean;
  onUnauthorized: () => void;
  onCountChange?: (unhandledCount: number) => void;
}

export function InboxPage({
  applierEnabled = true,
  onUnauthorized,
  onCountChange,
}: InboxPageProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const [tab, setTab] = useState<InboxEntryStatus>("new");
  const [items, setItems] = useState<InboxEntry[] | null>(null);
  const [held, setHeld] = useState<readonly string[]>([]);
  const [counts, setCounts] = useState<InboxCounts>({ new: 0, kept: 0, done: 0, archived: 0 });
  const [loadError, setLoadError] = useState("");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);
  const revisionRef = useRef(0);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;

  const updateCounts = useCallback((next: InboxCounts) => {
    setCounts(next);
    onCountChangeRef.current?.(next.new);
  }, []);

  // Read Android GET share_target query parameters (?title=&text=&url=), prefill the
  // capture box without auto-saving, and strip the parameters from the address bar.
  useEffect(() => {
    if (location.search === "") return;
    const params = new URLSearchParams(location.search);
    if (!params.has("title") && !params.has("text") && !params.has("url")) return;
    const prefilled = buildSharePrefill({
      title: params.get("title"),
      text: params.get("text"),
      url: params.get("url"),
    });
    if (prefilled !== "") {
      setText(prefilled);
      setTab("new");
      textRef.current?.focus();
    }
    navigate(location.pathname, { replace: true });
  }, [location.pathname, location.search, navigate]);

  const loadList = useCallback(
    async (signal?: AbortSignal) => {
      const startRevision = revisionRef.current;
      try {
        const response = await fetchInbox(undefined, {
          ...(signal === undefined ? {} : { signal }),
          onUnauthorized,
        });
        if (signal?.aborted || revisionRef.current !== startRevision) return;
        setItems(response.items);
        setHeld(response.held ?? []);
        updateCounts(response.counts);
        setLoadError("");
      } catch (failure: unknown) {
        if (signal?.aborted) return;
        if (failure instanceof UnauthorizedError) {
          onUnauthorized();
          return;
        }
        setLoadError("Unable to load inbox.");
      }
    },
    [onUnauthorized, updateCounts],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [loadList]);

  const hasSummarizing = useMemo(
    () =>
      items !== null &&
      items.some((item) => item.summary_status === "pending" || item.summary_status === "running"),
    [items],
  );

  useEffect(() => {
    if (!hasSummarizing) return undefined;
    const controller = new AbortController();
    const stopPoll = startVisibilityInterval(() => {
      void loadList(controller.signal);
    }, POLL_MS);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [hasSummarizing, loadList]);

  const setItemBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const setItemError = useCallback((id: string, message: string | null) => {
    setRowErrors((current) => {
      if (message === null) {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      }
      return { ...current, [id]: message };
    });
  }, []);

  const handleSave = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    const trimmed = text.trim();
    const trimmedNote = note.trim();
    if (saving || trimmed === "") return;
    if (trimmed.length > INBOX_TEXT_MAX_CHARS) {
      setSaveError("Item text is too long.");
      return;
    }
    if (trimmedNote.length > INBOX_NOTE_MAX_CHARS) {
      setSaveError("Note is too long.");
      return;
    }
    const payload = { text: trimmed, ...(trimmedNote === "" ? {} : { note: trimmedNote }) };
    if (utf8Encoder.encode(JSON.stringify(payload)).byteLength > INBOX_BODY_LIMIT) {
      setSaveError("Item is too large to save.");
      return;
    }
    setSaving(true);
    setSaveError("");
    revisionRef.current += 1;
    try {
      const response = await postInboxItem(payload, { onUnauthorized });
      revisionRef.current += 1;
      setItems((current) => [response.item, ...(current ?? [])]);
      if (response.counts !== undefined) {
        updateCounts(response.counts);
      }
      setText("");
      setNote("");
      setTab("new");
      setQuery("");
      setSearchOpen(false);
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setSaveError(
        failure instanceof ApiResponseError && failure.status === 413
          ? "Item is too large to save."
          : "Could not save item. Try again.",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (item: InboxEntry, nextStatus: InboxEntryStatus) => {
    setItemBusy(item.id, true);
    setItemError(item.id, null);
    setConfirmDeleteId((current) => (current === item.id ? null : current));
    revisionRef.current += 1;
    try {
      const response = await patchInboxItem(item.id, { status: nextStatus }, { onUnauthorized });
      revisionRef.current += 1;
      setItems((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === item.id ? response.item : entry)),
      );
      if (response.counts !== undefined) {
        updateCounts(response.counts);
      }
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setItemError(item.id, "Could not update item.");
    } finally {
      setItemBusy(item.id, false);
    }
  };

  const handleSaveNote = async (item: InboxEntry) => {
    const trimmed = noteDraft.trim();
    if (trimmed.length > INBOX_NOTE_MAX_CHARS) {
      setItemError(item.id, "Note is too long.");
      return;
    }
    setItemBusy(item.id, true);
    setItemError(item.id, null);
    revisionRef.current += 1;
    try {
      const response = await patchInboxItem(item.id, { note: trimmed }, { onUnauthorized });
      revisionRef.current += 1;
      setItems((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === item.id ? response.item : entry)),
      );
      setEditingNoteId(null);
      setNoteDraft("");
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setItemError(item.id, "Could not save note.");
    } finally {
      setItemBusy(item.id, false);
    }
  };

  const handleDelete = async (id: string) => {
    setItemBusy(id, true);
    setItemError(id, null);
    revisionRef.current += 1;
    try {
      const response = await deleteInboxItem(id, { onUnauthorized });
      revisionRef.current += 1;
      setItems((current) =>
        current === null ? current : current.filter((entry) => entry.id !== id),
      );
      updateCounts(response.counts);
      setConfirmDeleteId((current) => (current === id ? null : current));
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      setItemError(id, "Could not delete item.");
    } finally {
      setItemBusy(id, false);
    }
  };

  const handleRetrySummary = async (id: string) => {
    setItemBusy(id, true);
    setItemError(id, null);
    revisionRef.current += 1;
    try {
      const response = await postInboxSummarize(id, { onUnauthorized });
      revisionRef.current += 1;
      setItems((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === id ? response.item : entry)),
      );
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) {
        onUnauthorized();
        return;
      }
      if (failure instanceof ApiResponseError && failure.detail === "busy") {
        setItemError(id, SUMMARY_ERROR_LABELS.busy);
      } else if (failure instanceof ApiResponseError && failure.detail === "provider_unavailable") {
        setItemError(id, SUMMARY_ERROR_LABELS.unavailable);
      } else {
        setItemError(id, "Could not start summary.");
      }
    } finally {
      setItemBusy(id, false);
    }
  };

  const openChatForItem = (item: InboxEntry) => {
    navigate("/new", {
      state: {
        inboxItemId: item.id,
        prefillMessage: buildInboxChatDraft(item),
      },
    });
  };

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
    searchToggleRef.current?.focus();
  };

  const needle = query.trim().toLowerCase();
  const searching = needle !== "" && items !== null;
  const matchingItems = useMemo(
    () =>
      needle === "" ? (items ?? []) : (items ?? []).filter((item) => matchesSearch(item, needle)),
    [items, needle],
  );
  const visibleItems = matchingItems.filter((item) => item.status === tab);
  // While searching, the tabs count matches; the navigation badge keeps the real count.
  const tabCounts = { ...counts };
  if (searching) {
    for (const entry of TABS) {
      tabCounts[entry.id] = matchingItems.filter((item) => item.status === entry.id).length;
    }
  }
  const activeTabInfo = TABS.find((entry) => entry.id === tab) ?? TABS[0]!;
  const canSave = !saving && text.trim() !== "";

  return (
    <section aria-labelledby="inbox-heading" className="inbox-page">
      <div className="inbox-head">
        <h1 id="inbox-heading" className="page-title">
          Inbox
        </h1>
        <button
          ref={searchToggleRef}
          type="button"
          className="btn-quiet inbox-search-toggle"
          aria-label="Search Inbox"
          aria-expanded={searchOpen}
          aria-controls={searchOpen ? "inbox-search" : undefined}
          onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
        >
          <SearchIcon />
        </button>
      </div>

      {searchOpen ? (
        <div id="inbox-search" className="inbox-search" role="search">
          <input
            ref={searchRef}
            type="search"
            className="inbox-search-input"
            aria-label="Search Inbox in all tabs"
            placeholder="Search all tabs"
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                closeSearch();
              }
            }}
          />
          {query !== "" ? (
            <button
              type="button"
              className="btn-quiet inbox-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <CloseIcon />
            </button>
          ) : null}
        </div>
      ) : null}
      <p className="visually-hidden" role="status">
        {searching
          ? `${matchingItems.length} ${matchingItems.length === 1 ? "match" : "matches"} in all tabs`
          : ""}
      </p>

      <form className="inbox-capture" onSubmit={(event) => void handleSave(event)}>
        <label className="visually-hidden" htmlFor="inbox-text">
          Text or link
        </label>
        <textarea
          id="inbox-text"
          ref={textRef}
          className="inbox-capture-text"
          placeholder="Paste a link, idea, or note…"
          rows={2}
          maxLength={INBOX_TEXT_MAX_CHARS}
          value={text}
          readOnly={saving}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSave) {
              event.preventDefault();
              void handleSave();
            }
          }}
        />
        <div className="inbox-capture-bar">
          <label className="visually-hidden" htmlFor="inbox-note">
            Note (optional)
          </label>
          <input
            id="inbox-note"
            type="text"
            className="inbox-capture-note"
            placeholder="Optional note"
            maxLength={INBOX_NOTE_MAX_CHARS}
            value={note}
            readOnly={saving}
            onChange={(event) => setNote(event.target.value)}
          />
          <button type="submit" className="btn-primary inbox-save-btn" disabled={!canSave}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
        {saveError !== "" ? (
          <p className="error-text inbox-capture-error" role="alert">
            {saveError}
          </p>
        ) : null}
      </form>

      <div className="page-tabs" role="tablist" aria-label="Inbox views">
        {TABS.map((entry) => {
          const count = tabCounts[entry.id];
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              className="page-tab"
              aria-selected={tab === entry.id}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
              {count > 0 || searching ? <span className="inbox-tab-count"> {count}</span> : null}
            </button>
          );
        })}
      </div>

      {loadError !== "" ? <LoadError message={loadError} onRetry={() => void loadList()} /> : null}

      {items === null ? (
        loadError === "" ? (
          <div className="card">
            <p className="page-lead" role="status">
              Loading inbox…
            </p>
          </div>
        ) : null
      ) : visibleItems.length === 0 ? (
        <div className="card feed-empty">
          <p className="feed-empty-text">
            {!searching
              ? activeTabInfo.empty
              : matchingItems.length === 0
                ? "No saved items match your search."
                : `No matches in ${activeTabInfo.label}. Try a tab with matches.`}
          </p>
        </div>
      ) : (
        <div className="row-list">
          {visibleItems.map((item) => {
            const safeLink = safeHttpUrl(item.url);
            const busy = busyIds.has(item.id);
            const rowError = rowErrors[item.id];
            const confirmingDelete = confirmDeleteId === item.id;
            const summaryFailed =
              item.summary_status === "failed" || item.summary_status === "unavailable";
            const summaryBusy =
              item.summary_status === "pending" || item.summary_status === "running";
            const isApply = item.suggested_action === "apply" && applierEnabled;
            const title = displayTitle(item);
            const rawText = item.text.trim();
            const showRawText = rawText !== "" && rawText !== title;

            // The row's own button; the open row lists only the others.
            const primary =
              item.status === "archived" || item.status === "done"
                ? "inbox"
                : isApply
                  ? "apply"
                  : item.suggested_action === "idea" && item.status === "new"
                    ? "keep"
                    : "chat";
            let primaryAction: ReactElement;
            if (primary === "inbox") {
              primaryAction = (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void handleStatusChange(item, "new")}
                >
                  Back to Inbox
                </button>
              );
            } else if (primary === "apply") {
              primaryAction = (
                <Link to="/applier" state={applierStateForItem(item)} className="btn-secondary">
                  Open in Applier
                </Link>
              );
            } else if (primary === "keep") {
              primaryAction = (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void handleStatusChange(item, "kept")}
                >
                  Keep
                </button>
              );
            } else {
              primaryAction = (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => openChatForItem(item)}
                >
                  Start chat
                </button>
              );
            }

            return (
              <ItemRow
                key={item.id}
                title={title}
                meta={
                  <>
                    {item.summary_status === "ready" && item.suggested_action !== null ? (
                      <span className="meta-part">{ACTION_LABELS[item.suggested_action]}</span>
                    ) : null}
                    {summaryBusy ? (
                      <span className="meta-part">
                        {held.includes(item.id)
                          ? "Summary waits for room in your subscription"
                          : "Summarizing…"}
                      </span>
                    ) : null}
                    {item.summary_status === "failed" ? (
                      <span className="meta-part meta-alert">Summary failed</span>
                    ) : null}
                    {item.summary_status === "unavailable" ? (
                      <span className="meta-part">Summary unavailable</span>
                    ) : null}
                    {safeLink !== null ? (
                      <span className="meta-part">
                        <a href={safeLink.href} target="_blank" rel="noopener noreferrer">
                          {safeLink.host}
                        </a>
                      </span>
                    ) : null}
                    <span className="meta-part">{relativeTime(item.created_at)}</span>
                  </>
                }
                notice={
                  <>
                    {item.summary_status === "ready" && item.summary_text ? (
                      <p className="inbox-summary">{item.summary_text}</p>
                    ) : null}
                    {rowError !== undefined ? (
                      <div className="item-row-notice">
                        <p className="error-text" role="alert">
                          {rowError}
                        </p>
                      </div>
                    ) : null}
                  </>
                }
                action={
                  <>
                    {primaryAction}
                    {item.status === "done" || item.status === "archived" ? null : (
                      <button
                        type="button"
                        className="btn-quiet"
                        disabled={busy}
                        onClick={() => void handleStatusChange(item, "done")}
                      >
                        Done
                      </button>
                    )}
                  </>
                }
              >
                {summaryFailed ? (
                  <div className="inbox-summary-notice" role="status">
                    <span>{summaryFailureMessage(item)}</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void handleRetrySummary(item.id)}
                    >
                      Try again
                    </button>
                  </div>
                ) : null}

                {showRawText ? <p className="inbox-raw-text">{rawText}</p> : null}

                {editingNoteId === item.id ? (
                  <form
                    className="inbox-note-edit"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSaveNote(item);
                    }}
                  >
                    <label className="visually-hidden" htmlFor={`inbox-note-${item.id}`}>
                      Note
                    </label>
                    <input
                      id={`inbox-note-${item.id}`}
                      type="text"
                      className="text-field"
                      maxLength={INBOX_NOTE_MAX_CHARS}
                      value={noteDraft}
                      disabled={busy}
                      autoFocus
                      onChange={(event) => setNoteDraft(event.target.value)}
                    />
                    <div className="feed-actions">
                      <button type="submit" className="btn-primary" disabled={busy}>
                        Save note
                      </button>
                      <button
                        type="button"
                        className="btn-quiet"
                        disabled={busy}
                        onClick={() => {
                          setEditingNoteId(null);
                          setNoteDraft("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : item.note !== "" ? (
                  <p className="feed-line">
                    <span className="feed-line-label">Note: </span>
                    {item.note}
                  </p>
                ) : null}

                <div className="feed-actions">
                  {primary !== "chat" ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => openChatForItem(item)}
                    >
                      Start chat
                    </button>
                  ) : null}
                  {applierEnabled && primary !== "apply" ? (
                    <Link to="/applier" state={applierStateForItem(item)} className="btn-secondary">
                      Open in Applier
                    </Link>
                  ) : null}
                  {editingNoteId !== item.id ? (
                    <button
                      type="button"
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() => {
                        setEditingNoteId(item.id);
                        setNoteDraft(item.note);
                      }}
                    >
                      {item.note === "" ? "Add note" : "Edit note"}
                    </button>
                  ) : null}
                  {item.status !== "kept" && primary !== "keep" ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void handleStatusChange(item, "kept")}
                    >
                      Keep
                    </button>
                  ) : null}
                  {item.status === "archived" ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void handleStatusChange(item, "done")}
                    >
                      Done
                    </button>
                  ) : null}
                  {item.status !== "new" && primary !== "inbox" ? (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void handleStatusChange(item, "new")}
                    >
                      Back to Inbox
                    </button>
                  ) : null}
                  {item.chat_session_id !== null ? (
                    <Link to={`/work/${item.chat_session_id}/chat`} className="btn-quiet">
                      Open chat
                    </Link>
                  ) : null}
                  {confirmingDelete ? (
                    <>
                      <button
                        type="button"
                        className="btn-secondary inbox-delete-confirm"
                        disabled={busy}
                        onClick={() => void handleDelete(item.id)}
                      >
                        Confirm delete
                      </button>
                      <button
                        type="button"
                        className="btn-quiet"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() => setConfirmDeleteId(item.id)}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </ItemRow>
            );
          })}
        </div>
      )}
    </section>
  );
}
