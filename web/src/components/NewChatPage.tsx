import {
  CHAT_MAX_USER_MESSAGE_BYTES,
  type ChatModelChoice,
  type ChatModelsResponse,
} from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ApiResponseError, fetchChatModels, postSession, UnauthorizedError } from "../api.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { ModelPicker } from "./ModelPicker.js";

export function NewChatPage({
  catalog,
  onPreference,
  onStarted,
  onUnauthorized,
}: {
  catalog: ChatModelsResponse | null;
  onPreference: (choice: ChatModelChoice) => void;
  onStarted: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const [localCatalog, setLocalCatalog] = useState<ChatModelsResponse | null>(null);
  const [modelsError, setModelsError] = useState("");
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<ChatModelChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const request = useRef<{ id: string; message: string } | null>(null);
  const navigate = useNavigate();

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    if (catalog !== null) return;
    const abort = new AbortController();
    void fetchChatModels({ signal: abort.signal }).then(setLocalCatalog, (failure: unknown) => {
      if (abort.signal.aborted) return;
      if (failure instanceof UnauthorizedError) onUnauthorized();
      else setModelsError("Unable to load chat models.");
    });
    return () => abort.abort();
  }, [catalog, onUnauthorized]);

  const available = catalog ?? localCatalog;
  const providers = available?.providers ?? [];
  const first = providers.find((group) => group.unavailable === undefined);
  const saved = selected ?? available?.last_choice;
  const choice = providers.some(
    (group) => group.provider === saved?.provider && group.unavailable === undefined,
  )
    ? saved
    : first === undefined
      ? null
      : {
          provider: first.provider,
          model: first.default_model,
          effort: first.default_effort,
        };

  return (
    <section className="new-chat" aria-labelledby="new-chat-heading">
      <h1 id="new-chat-heading" className="page-title">
        New chat
      </h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || choice == null || message.trim() === "") return;
          if (new TextEncoder().encode(message).length > CHAT_MAX_USER_MESSAGE_BYTES) {
            setError("Your message is too long.");
            return;
          }
          if (request.current?.message !== message) {
            request.current = { id: crypto.randomUUID(), message };
          }
          setBusy(true);
          setError("");
          void postSession({
            source: "general",
            request_id: request.current.id,
            ...choice,
            effort: choice.effort ?? null,
            message,
          }).then(
            ({ session }) => {
              void onStarted();
              navigate(sessionWorkPath(session));
            },
            (failure: unknown) => {
              if (failure instanceof UnauthorizedError) onUnauthorized();
              else {
                setBusy(false);
                setError(
                  failure instanceof ApiResponseError && failure.detail
                    ? failure.detail
                    : "Unable to start the chat. Try sending again.",
                );
                input.current?.focus();
              }
            },
          );
        }}
      >
        <div className="chat-composer-box new-chat-composer">
          <label className="visually-hidden" htmlFor="new-chat-message">
            Message
          </label>
          <textarea
            id="new-chat-message"
            ref={input}
            className="chat-input"
            placeholder="Message"
            rows={5}
            value={message}
            readOnly={busy}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="chat-composer-bar">
            {choice == null ? null : (
              <ModelPicker
                providers={providers}
                choice={choice}
                disabled={busy}
                placement="down"
                onSelect={(next) => {
                  setSelected(next);
                  onPreference(next);
                }}
              />
            )}
            <button
              className="btn-primary new-chat-send"
              type="submit"
              disabled={busy || choice == null || message.trim() === ""}
            >
              {busy ? "Starting…" : "Send"}
            </button>
          </div>
        </div>
        {available === null && modelsError === "" ? <p role="status">Loading models…</p> : null}
        {available !== null && first === undefined ? (
          <p role="status">No chat provider is available.</p>
        ) : null}
        {error || modelsError ? (
          <p className="error-text" role="alert">
            {error || modelsError}
          </p>
        ) : null}
      </form>
    </section>
  );
}
