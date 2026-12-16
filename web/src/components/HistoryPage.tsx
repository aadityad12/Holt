import type { HistoryEntryDto } from "@holt/shared";
import { useState } from "react";

export interface HistoryPageProps {
  entries: readonly HistoryEntryDto[];
  /** The transcript currently shown, as plain text. */
  transcript?: string | null;
  error?: string;
  onView: (id: number) => void;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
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
export function HistoryPage({ entries, transcript = null, error, onView }: HistoryPageProps) {
  const [openId, setOpenId] = useState<number | null>(null);

  return (
    <section aria-labelledby="history-heading">
      <h1 id="history-heading" className="page-title">
        History
      </h1>
      <p className="page-lead">Past sessions and their redacted transcripts.</p>
      {entries.length === 0 ? (
        <div className="card">
          <h2>No history yet</h2>
          <p className="page-lead">Cleaned-up sessions will be listed here.</p>
        </div>
      ) : (
        <ul className="history-list">
          {entries.map((entry) => (
            <li key={entry.id} className="card history-item">
              <p>
                <span className="history-when">{formatWhen(entry.created_at)}</span>
                <span className="history-key">{entry.key}</span>
              </p>
              <p className="page-lead">
                {entry.mode} · {formatDuration(entry.duration_seconds)} · {entry.outcome_note}
              </p>
              {entry.transcript_available ? (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setOpenId(entry.id);
                    onView(entry.id);
                  }}
                >
                  View transcript
                </button>
              ) : (
                <p className="page-lead">No transcript</p>
              )}
              {openId === entry.id && transcript !== null ? (
                <pre className="transcript">{transcript}</pre>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {error !== undefined && error !== "" ? <p className="error-text">{error}</p> : null}
    </section>
  );
}
