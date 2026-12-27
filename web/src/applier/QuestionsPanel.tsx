import {
  APPLIER_QUESTION_CHARS,
  type ApplierApplication,
  type ApplierSelection,
  type ChatModelChoice,
} from "@holt/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { isActive, PARTS, RUN_FAILURES, type AuthProps } from "./data.js";
import type { RoleActions } from "./parts.js";
import { Suggestion } from "./Suggestion.js";

/** What a question is about, such as "the resume". */
const subjectOf = (selection: ApplierSelection): string =>
  selection.kind === "posting" ? "the posting" : `the ${PARTS[selection.part].toLowerCase()}`;

/** Questions about one role. Each answer is one private call: no tools, and no web. */
export function QuestionsPanel({
  role,
  choice,
  actions,
  selection,
  onSelection,
  onChange,
  onUnauthorized,
}: AuthProps & {
  role: ApplierApplication;
  choice: ChatModelChoice | null;
  actions: RoleActions;
  /** The highlighted passage the next question is about. */
  selection: ApplierSelection | undefined;
  onSelection: (next: ApplierSelection | undefined) => void;
  onChange: (next: ApplierApplication) => void;
}) {
  const [text, setText] = useState("");
  const list = useRef<HTMLOListElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const run = role.question_run;
  const active = isActive(run);
  const count = role.messages.length;
  const unanswered = role.messages.at(-1)?.author === "owner";

  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [count, active, selection]);

  useEffect(() => {
    if (selection !== undefined) box.current?.focus();
  }, [selection]);

  async function ask(event: FormEvent) {
    event.preventDefault();
    // The passage stays, so that "make it shorter" is about the same lines.
    if (await actions.send("POST", "/messages", { choice, text: text.trim(), selection })) {
      setText("");
    }
  }

  return (
    <div className="applier-stack">
      <p className="field-hint">
        Holt answers from this posting, your profile and the prepared documents. It cannot open
        links. To change a line, highlight it in the PDF and say what you want.
      </p>
      {count > 0 && (
        <ol className="applier-messages" ref={list} aria-label="Conversation">
          {role.messages.map((message) => (
            <li key={message.id} data-author={message.author}>
              <span className="visually-hidden">
                {message.author === "owner" ? "You: " : "Holt: "}
              </span>
              {message.selection !== null && (
                <blockquote className="applier-about-text">
                  <span className="visually-hidden">About {subjectOf(message.selection)}: </span>
                  {message.selection.text}
                </blockquote>
              )}
              {message.author === "owner" ? (
                <p className="applier-plain">{message.text}</p>
              ) : (
                <SafeMarkdown>{message.text}</SafeMarkdown>
              )}
              {message.suggestion !== null && (
                <Suggestion
                  roleId={role.id}
                  messageId={message.id}
                  suggestion={message.suggestion}
                  onAccepted={() => onSelection(undefined)}
                  onChange={onChange}
                  onUnauthorized={onUnauthorized}
                />
              )}
            </li>
          ))}
        </ol>
      )}
      {active && (
        <div className="applier-actions">
          <p role="status">Holt is writing an answer…</p>
          <button
            type="button"
            className="btn-secondary"
            disabled={actions.busy}
            onClick={() => void actions.stop("question")}
          >
            Stop
          </button>
        </div>
      )}
      {!active && unanswered && run !== null && run.state !== "completed" && (
        <div className="applier-actions">
          <p className="applier-error" role="alert">
            There is no answer. {RUN_FAILURES[run.reason ?? "provider"]}
          </p>
          <button
            type="button"
            className="btn-secondary"
            disabled={actions.busy || choice === null}
            onClick={() => void actions.send("POST", "/messages", { choice })}
          >
            Ask again
          </button>
        </div>
      )}
      <form className="applier-stack" onSubmit={(event) => void ask(event)}>
        {selection !== undefined && (
          <div className="applier-about">
            <div className="applier-about-head">
              <strong>About {subjectOf(selection)}</strong>
              <button type="button" className="btn-quiet" onClick={() => onSelection(undefined)}>
                Ask about the whole role
              </button>
            </div>
            <p className="applier-about-text">{selection.text}</p>
          </div>
        )}
        <label className="applier-field">
          {selection === undefined ? "Ask about this role" : "Your question, or what to change"}
          <textarea
            ref={box}
            className="text-field"
            rows={3}
            required
            maxLength={APPLIER_QUESTION_CHARS}
            placeholder={
              selection?.kind === "document"
                ? "For example: make this shorter and start with the result."
                : "For example: which of my projects should I bring up in an interview?"
            }
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        {actions.error && (
          <p className="applier-error" role="alert">
            {actions.error}
          </p>
        )}
        <div className="applier-actions">
          <button
            className="btn-primary"
            disabled={
              actions.busy || active || choice === null || role.needs_posting || text.trim() === ""
            }
          >
            Ask
          </button>
        </div>
      </form>
    </div>
  );
}
