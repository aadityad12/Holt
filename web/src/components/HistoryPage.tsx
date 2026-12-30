import type { HistoryEntryDto } from "@holt/shared";
import { useState } from "react";
import { SearchIcon } from "./icons.js";
import { LoadError } from "./LoadError.js";
import { providerLabel } from "./session-status.js";

export interface HistoryPageProps {
  /** Null until they are loaded. */
  entries: readonly HistoryEntryDto[] | null;
  /** The transcript currently shown, as plain text. */
  transcript?: string | null;
  error?: string;
  onView: (id: number) => void;
  /** Called when the owner hides an open transcript. */
  onHide?: () => void;
  /** Asks for the list again after a failure. */
  onRetry: () => void;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) {
    return "—";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Past sessions and one transcript. The transcript is a text child of `<pre>`,
 * so the browser escapes it. Nothing here parses the transcript as HTML.
 */
export function HistoryPage({
  entries,
  transcript = null,
  error = "",
  onView,
  onHide,
  onRetry,
}: HistoryPageProps) {
  const [openId, setOpenId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [transcriptsOnly, setTranscriptsOnly] = useState(false);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = entries?.filter((entry) => {
    const text =
      `${entry.title ?? ""} ${entry.key ?? ""} ${entry.outcome_note} ${providerLabel(entry.provider)}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const withTranscript = matches?.filter((entry) => entry.transcript_available);
  const found = transcriptsOnly ? withTranscript : matches;

  return (
    <section aria-labelledby="history-heading">
      <h1 id="history-heading" className="page-title">
        History
      </h1>
      <p className="page-lead">
        Past chats and work sessions. Known secrets are taken out of the transcripts.
      </p>
      {error !== "" && openId === null ? <LoadError message={error} onRetry={onRetry} /> : null}
      {entries === null ? (
        error === "" ? (
          <div className="card">
            <p className="page-lead">Loading history…</p>
          </div>
        ) : null
      ) : entries.length === 0 ? (
        <div className="card">
          <h2>No history yet</h2>
          <p className="page-lead">
            A chat you archive, or a session you clean up, is listed here.
          </p>
        </div>
      ) : (
        <>
          <div className="history-tools">
            <div className="history-search" role="search">
              <SearchIcon />
              <input
                type="search"
                aria-label="Search history"
                placeholder="Title, issue or provider"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <button
              type="button"
              className="history-filter"
              aria-pressed={transcriptsOnly}
              onClick={() => setTranscriptsOnly(!transcriptsOnly)}
            >
              With transcript <span>{withTranscript?.length}</span>
            </button>
          </div>
          {found?.length === 0 ? (
            <div className="history-empty">
              <p className="page-lead" role="status">
                {words.length === 0
                  ? "No entry in your history has a transcript."
                  : `Nothing ${transcriptsOnly ? "with a transcript " : ""}matches “${search.trim()}”.`}
              </p>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setSearch("");
                  setTranscriptsOnly(false);
                }}
              >
                {words.length === 0
                  ? "Show all history"
                  : transcriptsOnly
                    ? "Clear search and filter"
                    : "Clear search"}
              </button>
            </div>
          ) : null}
          <ul className="history-list row-list" hidden={found?.length === 0}>
            {found?.map((entry) => {
              const open = openId === entry.id;
              const failed = entry.exit_code !== null && entry.exit_code !== 0;
              return (
                <li key={entry.id} className="card history-item" data-failed={failed || undefined}>
                  <div className="history-head">
                    <div>
                      <h2 className="feed-card-title">{entry.title ?? entry.key ?? "Chat"}</h2>
                      {entry.outcome_note === "cleaned up" ||
                      entry.outcome_note === "Chat archived" ? null : (
                        <p className="history-note">{entry.outcome_note}</p>
                      )}
                      <p className="feed-meta">
                        <time dateTime={entry.created_at}>{formatWhen(entry.created_at)}</time> ·{" "}
                        {providerLabel(entry.provider)} · {formatDuration(entry.duration_seconds)}
                        {failed ? (
                          <span className="history-error">
                            {" "}
                            · ended with an error (code {entry.exit_code})
                          </span>
                        ) : null}
                        {entry.transcript_available ? "" : " · no transcript"}
                      </p>
                    </div>
                    {entry.transcript_available ? (
                      <button
                        type="button"
                        className="btn-secondary"
                        aria-expanded={open}
                        onClick={() => {
                          if (open) {
                            setOpenId(null);
                            onHide?.();
                            return;
                          }
                          setOpenId(entry.id);
                          onView(entry.id);
                        }}
                      >
                        {open ? "Hide transcript" : "View transcript"}
                      </button>
                    ) : null}
                  </div>
                  {!open ? null : transcript !== null ? (
                    <pre className="transcript">{transcript}</pre>
                  ) : error !== "" ? (
                    <LoadError message={error} onRetry={() => onView(entry.id)} />
                  ) : (
                    <p className="feed-meta" role="status">
                      Loading transcript…
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
