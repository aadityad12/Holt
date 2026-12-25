/** The small forms of the Usage pages: fields in a row, one button, and what became of it. */
import { useState, type FormEvent, type ReactNode } from "react";
import { ApiResponseError } from "../api.js";

export function SettingsForm<Change>({
  save,
  change,
  button,
  children,
}: {
  save: (change: Change) => Promise<{ saved: boolean }>;
  change: (data: FormData) => Change;
  button: string;
  children: ReactNode;
}) {
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    void Promise.resolve()
      .then(() => save(change(form)))
      .then(
        ({ saved }) => {
          setError(false);
          setMessage(
            saved ? "Saved." : "The same reading was already saved in the last 10 minutes.",
          );
        },
        (failure: unknown) => {
          setError(true);
          setMessage(
            failure instanceof ApiResponseError
              ? (failure.detail ?? "Unable to save.")
              : "Unable to save.",
          );
        },
      )
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="usage-fields">
        {children}
        <button className="btn-primary" type="submit">
          {button}
        </button>
      </fieldset>
      {message && <p role={error ? "alert" : "status"}>{message}</p>}
    </form>
  );
}

export function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="usage-disclosure">
      <summary>{title}</summary>
      <div>{children}</div>
    </details>
  );
}
