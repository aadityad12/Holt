import type { HistoryEntryDto } from "@holt/shared";
import { useState } from "react";
import { LoadError } from "./LoadError.js";
import { providerLabel } from "./session-status.js";

export interface HistoryPageProps {
  /** Null until they are loaded. */
  entries: readonly HistoryEntryDto[] | null;
  /** The transcript currently shown, as plain text. */
  transcript?: string | null;
  error?: string;
  onView: (id: number) => void;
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
  onRetry,
}: HistoryPageProps) {
  const [openId, setOpenId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = entries?.filter((entry) => {
    const text = `${entry.title ?? ""} ${entry.key ?? ""} ${entry.outcome_note}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });

  return (
    <section aria-labelledby="history-heading">
      <h1 id="history-heading" className="page-title">
        History
      </h1>
      <p className="page-lead">Past sessions and their redacted transcripts.</p>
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
          <p className="page-lead">Cleaned-up sessions will be listed here.</p>
        </div>
      ) : (
        <>
          <input
            type="search"
            className="text-field history-search"
            aria-label="Search history"
            placeholder="Search by title, repository or issue"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {found?.length === 0 ? (
            <p className="page-lead" role="status">
              Nothing in your history matches “{search.trim()}”.
            </p>
          ) : null}
          <ul className="history-list row-list">
            {found?.map((entry) => {
              const open = openId === entry.id;
              return (
                <li key={entry.id} className="card history-item">
                  <div className="history-head">
                    <div>
                      <h2 className="feed-card-title">{entry.title ?? entry.key ?? "Chat"}</h2>
                      <p className="feed-meta">
                        <time dateTime={entry.created_at}>{formatWhen(entry.created_at)}</time> ·{" "}
                        {providerLabel(entry.provider)} ·{" "}
                        {entry.key === null ? "" : `${entry.mode} · `}
                        {formatDuration(entry.duration_seconds)}
                        {entry.exit_code === null || entry.exit_code === 0
                          ? ""
                          : ` · ended with an error (code ${entry.exit_code})`}
                        {entry.transcript_available ? "" : " · no transcript"}
                      </p>
                      {entry.outcome_note === "cleaned up" ||
                      entry.outcome_note === "Chat archived" ? null : (
                        <p className="history-note">{entry.outcome_note}</p>
                      )}
                    </div>
                    {entry.transcript_available ? (
                      <button
                        type="button"
                        className="btn-quiet"
                        aria-expanded={open}
                        onClick={() => {
                          if (open) {
                            setOpenId(null);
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
