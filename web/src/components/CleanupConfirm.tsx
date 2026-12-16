import { useState } from "react";

export interface CleanupConfirmProps {
  /** The session's item key. Force clean up requires this exact text. */
  itemKey: string;
  busy?: boolean;
  error?: string;
  onCleanup: (body: { stopFirst?: boolean; force?: boolean; confirmKey?: string }) => void;
}

/** A normal clean up that was asked for and not confirmed yet. */
type Asked = "clean" | "stop";

/**
 * Confirms a normal clean up, or a forced one after the owner types the key.
 * The key is rendered as text, never as HTML.
 */
export function CleanupConfirm({ itemKey, busy = false, error, onCleanup }: CleanupConfirmProps) {
  const [confirmKey, setConfirmKey] = useState("");
  const [asked, setAsked] = useState<Asked | null>(null);
  const forceReady = confirmKey === itemKey && itemKey !== "";

  return (
    <div className="card cleanup-card">
      <h2>Clean up</h2>
      <p className="page-lead">
        Clean up stops a finished session, keeps a redacted transcript, and leaves the clone and its
        branches in place.
      </p>
      {asked === null ? (
        <div className="cleanup-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => setAsked("clean")}
          >
            Clean up
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => setAsked("stop")}
          >
            Stop and clean up
          </button>
        </div>
      ) : (
        <div className="cleanup-actions" role="group" aria-label="Confirm clean up">
          <p>
            {asked === "stop" ? "Stop the session and clean up" : "Clean up"}{" "}
            <span className="cleanup-key">{itemKey}</span>?
          </p>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => {
              setAsked(null);
              onCleanup(asked === "stop" ? { stopFirst: true } : {});
            }}
          >
            {asked === "stop" ? "Confirm stop and clean up" : "Confirm clean up"}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => setAsked(null)}
          >
            Cancel
          </button>
        </div>
      )}
      <form
        className="cleanup-force"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && forceReady) {
            onCleanup({ force: true, confirmKey });
          }
        }}
      >
        <label htmlFor="cleanup-confirm-key">
          Force clean up: type <span className="cleanup-key">{itemKey}</span>
        </label>
        <input
          id="cleanup-confirm-key"
          value={confirmKey}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setConfirmKey(event.target.value)}
        />
        <button type="submit" className="btn-secondary" disabled={busy || !forceReady}>
          Force clean up
        </button>
      </form>
      {error !== undefined && error !== "" ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
