import {
  APPLIER_QUESTION_CHARS,
  type ApplierApplication,
  type ChatModelChoice,
} from "@holt/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { isActive, RUN_FAILURES } from "./data.js";
import type { RoleActions } from "./parts.js";

/** Questions about one role. Each answer is one private call: no tools, and no web. */
export function QuestionsPanel({
  role,
  choice,
  actions,
}: {
  role: ApplierApplication;
  choice: ChatModelChoice | null;
  actions: RoleActions;
}) {
  const [text, setText] = useState("");
  const list = useRef<HTMLOListElement>(null);
  const run = role.question_run;
  const active = isActive(run);
  const count = role.messages.length;
  const unanswered = role.messages.at(-1)?.author === "owner";

  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [count, active]);

  async function ask(event: FormEvent) {
    event.preventDefault();
    if (await actions.send("POST", "/messages", { choice, text: text.trim() })) setText("");
  }

  return (
    <div className="applier-stack">
      <p className="field-hint">
        Holt answers from this posting, your profile and the prepared documents. It cannot open
        links or change anything.
      </p>
      {count > 0 && (
        <ol className="applier-messages" ref={list} aria-label="Conversation">
          {role.messages.map((message) => (
            <li key={message.id} data-author={message.author}>
              <span className="visually-hidden">
                {message.author === "owner" ? "You: " : "Holt: "}
              </span>
              {message.author === "owner" ? (
                <p className="applier-plain">{message.text}</p>
              ) : (
                <SafeMarkdown>{message.text}</SafeMarkdown>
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
        <label className="applier-field">
          Ask about this role
          <textarea
            className="text-field"
            rows={3}
            required
            maxLength={APPLIER_QUESTION_CHARS}
            placeholder="For example: which of my projects should I bring up in an interview?"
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
