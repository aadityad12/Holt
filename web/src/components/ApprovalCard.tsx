/**
 * One request of an agent for the owner's approval: what it wants to run or change,
 * shown exactly, and three ways to answer. Approve once, Deny, Deny with a message.
 * There is no "approve all" and nothing is remembered: every request is answered on its own.
 *
 * Everything the agent wrote is shown as text, in <pre><code> or as a diff of text
 * lines: a command that contains `<b>x</b>`, or a diff that contains `</pre>`, is
 * shown as those characters and does nothing. Nothing here sets HTML.
 */
import {
  APPROVAL_GUARD_NOTE,
  APPROVAL_MESSAGE_MAX_CHARS,
  APPROVAL_TRUNCATED_NOTE,
  type ApprovalDto,
  type ApprovalStatus,
} from "@holt/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiResponseError, fetchApprovals, postApproval, UnauthorizedError } from "../api.js";
import { DiffView } from "./DiffView.js";

const STATUS_LABELS: Record<Exclude<ApprovalStatus, "pending">, string> = {
  approved: "Approved",
  denied: "Denied",
  expired: "Expired",
};

export interface ApprovalCardProps {
  approval: ApprovalDto;
  /** The request changed: answered, expired or read again. */
  onUpdate: (approval: ApprovalDto) => void;
  /** The sign-in ended. */
  onUnauthorized?: () => void;
}

/** What the request is about, as text. */
function Request({ approval }: { approval: ApprovalDto }) {
  const { command, file_path: path, diff, summary } = approval;
  const nothingElse = command === undefined && path === undefined && diff === undefined;
  return (
    <div className="approval-request">
      {path === undefined ? null : (
        <p className="approval-path">
          <span className="approval-label">File</span> <code>{path}</code>
        </p>
      )}
      {command === undefined ? null : (
        <pre className="chat-pre approval-command" aria-label="Command">
          <code>{command}</code>
        </pre>
      )}
      {diff === undefined ? null : <DiffView diff={diff} />}
      {nothingElse ? (
        <pre className="chat-pre approval-summary" aria-label="Input">
          <code>{summary}</code>
        </pre>
      ) : null}
    </div>
  );
}

export function ApprovalCard({ approval, onUpdate, onUnauthorized }: ApprovalCardProps) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const element = useRef<HTMLDivElement | null>(null);
  const pending = approval.status === "pending";
  // Part of the request is hidden: it can be denied, never approved.
  const truncated = approval.truncated === true;

  // A tap on the notification opens the chat at `#approval-<id>`: this is the card to show.
  useEffect(() => {
    if (window.location.hash === `#approval-${approval.id}`) {
      element.current?.scrollIntoView?.({ block: "center" });
    }
  }, [approval.id]);

  const unauthorized = onUnauthorized === undefined ? {} : { onUnauthorized };

  const answer = async (decision: "approve" | "deny", message?: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      const done = await postApproval(
        approval.id,
        {
          decision,
          sessionId: approval.session_id,
          ...(message === undefined || message.trim() === "" ? {} : { message: message.trim() }),
        },
        unauthorized,
      );
      onUpdate(done.approval);
      setNoting(false);
    } catch (error) {
      // The request layer has called `onUnauthorized` already (or sent the owner to sign in).
      if (error instanceof UnauthorizedError) return;
      if (
        error instanceof ApiResponseError &&
        (error.status === 409 || error.status === 410 || error.status === 502)
      ) {
        // Answered elsewhere or out of time: show where the request really stands.
        try {
          const listed = await fetchApprovals(approval.session_id, unauthorized);
          const current = listed.approvals.find((other) => other.id === approval.id);
          if (current !== undefined) {
            onUpdate(current);
            return;
          }
        } catch (refreshError) {
          if (refreshError instanceof UnauthorizedError) return;
          /* Fall back to what the refusal says. */
        }
        if (error.status === 410 || error.status === 502)
          onUpdate({ ...approval, status: "expired" });
        else setProblem("Someone already answered this.");
        return;
      }
      setProblem(
        error instanceof ApiResponseError && error.status === 404
          ? "This request no longer exists."
          : "Your answer could not be sent. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const sendNote = (event: FormEvent): void => {
    event.preventDefault();
    void answer("deny", note);
  };

  return (
    <div
      id={`approval-${approval.id}`}
      ref={element}
      className="approval-card"
      data-status={approval.status}
      role="group"
      aria-label={`Approval needed: ${approval.tool}`}
    >
      <p className="approval-head">
        <strong>{pending ? "Approval needed" : "Approval"}</strong>{" "}
        <span className="approval-tool">{approval.tool}</span>
        {approval.status === "pending" ? null : (
          <span className={`chat-badge approval-badge approval-badge-${approval.status}`}>
            {STATUS_LABELS[approval.status]}
          </span>
        )}
      </p>
      {approval.guard_warning ? (
        <p className="approval-guard" role="note">
          Note: {APPROVAL_GUARD_NOTE}, even if you approve it.
        </p>
      ) : null}
      {truncated && pending ? (
        <p className="approval-truncated" role="alert">
          {APPROVAL_TRUNCATED_NOTE}
        </p>
      ) : null}
      <Request approval={approval} />
      {approval.status === "denied" && approval.decision_message !== null ? (
        <p className="approval-note">
          <span className="approval-label">Your note</span> {approval.decision_message}
        </p>
      ) : null}
      {approval.status === "expired" && approval.decision_message !== null ? (
        <p className="approval-note">{approval.decision_message}</p>
      ) : null}
      {pending ? (
        <div className="approval-actions">
          <button
            type="button"
            className="btn-primary approval-approve"
            disabled={busy || truncated}
            title={truncated ? "Not shown in full: it cannot be approved" : undefined}
            onClick={() => void answer("approve")}
          >
            Approve once
          </button>
          <button
            type="button"
            className="btn-secondary approval-deny"
            disabled={busy}
            onClick={() => void answer("deny")}
          >
            Deny
          </button>
          <button
            type="button"
            className="btn-secondary approval-deny-note"
            disabled={busy}
            aria-expanded={noting}
            onClick={() => setNoting((value) => !value)}
          >
            Deny with message
          </button>
        </div>
      ) : null}
      {pending && noting ? (
        <form className="approval-note-form" onSubmit={sendNote}>
          <label className="approval-label" htmlFor={`note-${approval.id}`}>
            Message for the agent
          </label>
          <textarea
            id={`note-${approval.id}`}
            className="chat-input"
            rows={2}
            maxLength={APPROVAL_MESSAGE_MAX_CHARS}
            value={note}
            placeholder="Say what to do instead"
            onChange={(event) => setNote(event.target.value)}
          />
          <button type="submit" className="btn-secondary" disabled={busy || note.trim() === ""}>
            Send denial
          </button>
        </form>
      ) : null}
      {problem === "" ? null : (
        <p className="chat-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
