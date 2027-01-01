import type { CleanupRequest, TestsResult } from "@holt/shared";
import { useId, useState } from "react";

export interface CleanupConfirmProps {
  /** The session's item key. Force clean up requires this exact text. */
  itemKey: string;
  /** The session worked in a separate copy, which goes with it. */
  separateCopy?: boolean;
  busy?: boolean;
  error?: string;
  taskKinds?: readonly string[];
  /** Task kind chosen when the session started, prefilled unless changed. */
  initialTaskKind?: string;
  onCancelAttachments: () => void;
  onCleanup: (body: CleanupRequest) => void;
}

/** A normal clean up that was asked for and not confirmed yet. */
type Asked = "clean" | "stop";

/**
 * Confirms a normal clean up, or a forced one after the owner types the key.
 * The key is rendered as text, never as HTML.
 */
export function CleanupConfirm({
  itemKey,
  separateCopy = false,
  busy = false,
  error,
  taskKinds = [],
  initialTaskKind = "",
  onCancelAttachments,
  onCleanup,
}: CleanupConfirmProps) {
  const taskKindId = useId();
  const [testsResult, setTestsResult] = useState<TestsResult>("unknown");
  const [taskKind, setTaskKind] = useState(initialTaskKind);
  const annotations: CleanupRequest = {
    ...(testsResult === "unknown" ? {} : { tests_result: testsResult }),
    ...(taskKinds.includes(taskKind)
      ? { task_kind: taskKind }
      : initialTaskKind !== "" && taskKind === ""
        ? { task_kind: null }
        : {}),
  };
  const [confirmKey, setConfirmKey] = useState("");
  const [asked, setAsked] = useState<Asked | null>(null);
  const forceReady = confirmKey === itemKey && itemKey !== "";
  const confirmAttachments = error === "confirm deletion of the attached files for this chat";

  if (confirmAttachments) {
    return (
      <div className="card cleanup-card">
        <div className="cleanup-actions" role="group" aria-label="Confirm attachment deletion">
          <p role="alert" className="error-text">
            This chat has attached files. Cleaning up will permanently delete them.
          </p>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => onCleanup({ ...annotations, deleteFiles: true })}
          >
            Delete attached files and clean up
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={onCancelAttachments}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="card cleanup-card">
      <h2>Clean up</h2>
      <p className="page-lead">
        {separateCopy
          ? "Clean up stops a finished session, keeps a redacted transcript, and deletes its separate copy. A copy with work that is not on GitHub is kept."
          : "Clean up stops a finished session, keeps a redacted transcript, and leaves the clone and its branches in place."}
      </p>
      <fieldset disabled={busy}>
        <legend>Test result</legend>
        <div className="cleanup-actions">
          {(
            [
              ["passed", "Passed"],
              ["failed", "Failed"],
              ["not_run", "Not run"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="theme-btn"
              aria-pressed={testsResult === value}
              onClick={() => setTestsResult(testsResult === value ? "unknown" : value)}
            >
              {label}
            </button>
          ))}
        </div>
        {testsResult === "unknown" && <span className="page-lead">Unknown</span>}
      </fieldset>
      {taskKinds.length > 0 && (
        <label htmlFor={taskKindId}>
          Task kind{" "}
          <select
            id={taskKindId}
            value={taskKinds.includes(taskKind) ? taskKind : ""}
            disabled={busy}
            onChange={(event) => setTaskKind(event.target.value)}
          >
            <option value="">Unknown</option>
            {taskKinds.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
      )}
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
              onCleanup(asked === "stop" ? { ...annotations, stopFirst: true } : annotations);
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
            onCleanup({ ...annotations, force: true, confirmKey });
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
