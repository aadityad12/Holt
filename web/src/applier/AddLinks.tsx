import {
  APPLIER_LINKS,
  APPLIER_LINKS_PARALLEL,
  applierDuplicateSchema,
  applierLinkResponseSchema,
  type ApplierApplication,
  type ApplierDuplicate,
  type ApplierLinkResponse,
} from "@holt/shared";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, apiRequest } from "../api.js";
import {
  API,
  errorText,
  LINK_PROBLEMS,
  roleTitle,
  STAGE_LABELS,
  today,
  type AuthProps,
} from "./data.js";

type Outcome =
  | { state: "waiting" | "reading" }
  | ({ state: "added" } & ApplierLinkResponse)
  | { state: "duplicate"; duplicate: ApplierDuplicate }
  | { state: "failed"; error: string };

function isLink(text: string): boolean {
  try {
    return /^https?:$/.test(new URL(text).protocol);
  } catch {
    return false;
  }
}

function Result({ outcome, onAgain }: { outcome: Outcome; onAgain: (anyway: boolean) => void }) {
  switch (outcome.state) {
    case "waiting":
      return <span className="applier-meta">Waiting…</span>;
    case "reading":
      return <span className="applier-meta">Reading…</span>;
    case "added": {
      const { application, problem } = outcome;
      const to = `/applier/roles/${application.id}`;
      return problem === null ? (
        <span>
          Added:{" "}
          <Link to={to}>
            {roleTitle(application)}
            {application.company && ` at ${application.company}`}
          </Link>
        </span>
      ) : (
        <span className="applier-link-problem">
          Added, but needs its text. {LINK_PROBLEMS[problem]} <Link to={to}>Paste the posting</Link>
        </span>
      );
    }
    case "duplicate":
      return (
        <>
          <span className="applier-link-problem">
            You may already have this role:{" "}
            <Link to={`/applier/roles/${outcome.duplicate.id}`}>
              {roleTitle(outcome.duplicate)}
              {outcome.duplicate.company && ` at ${outcome.duplicate.company}`}
            </Link>{" "}
            ({STAGE_LABELS[outcome.duplicate.status]}).
          </span>
          <button type="button" className="btn-secondary" onClick={() => onAgain(true)}>
            Add it anyway
          </button>
        </>
      );
    case "failed":
      return (
        <>
          <span className="applier-link-problem">Not added. {outcome.error}</span>
          <button type="button" className="btn-secondary" onClick={() => onAgain(false)}>
            Try again
          </button>
        </>
      );
  }
}

/** New roles from their links. Holt reads each page once and keeps the posting as text. */
export function AddLinks({
  initial,
  onAdded,
  onClose,
  onUnauthorized,
}: AuthProps & {
  initial: string;
  onAdded: (role: ApplierApplication) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState("");
  const [results, setResults] = useState<Record<string, Outcome>>();
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  const links = [...new Set(text.split(/\s+/).filter(Boolean))];
  const setResult = (link: string, outcome: Outcome) =>
    setResults((prior) => ({ ...prior, [link]: outcome }));

  const close = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  async function read(link: string, isAllowed = false, signal?: AbortSignal) {
    if (signal?.aborted) return;
    setResult(link, { state: "reading" });
    try {
      const answer = await apiRequest(`${API}/links`, {
        method: "POST",
        json: { link, date: today(), allow_duplicate: isAllowed },
        schema: applierLinkResponseSchema,
        ...(signal === undefined ? {} : { signal }),
        onUnauthorized,
      });
      if (signal?.aborted) return;
      setResult(link, { state: "added", ...answer });
      onAdded(answer.application);
    } catch (failure) {
      if (signal?.aborted) return;
      const known =
        failure instanceof ApiResponseError
          ? applierDuplicateSchema.safeParse(failure.body).data
          : undefined;
      setResult(
        link,
        known === undefined
          ? { state: "failed", error: errorText(failure) }
          : { state: "duplicate", duplicate: known.duplicate },
      );
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const wrong = links.find((link) => !isLink(link));
    if (wrong !== undefined) {
      setError(`“${wrong.slice(0, 60)}” is not a web address. Put one link on each line.`);
      return;
    }
    if (links.length > APPLIER_LINKS) {
      setError(`Holt takes up to ${APPLIER_LINKS} links at a time. These are ${links.length}.`);
      return;
    }
    setError("");
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setResults(Object.fromEntries(links.map((link) => [link, { state: "waiting" }])));
    const queue = [...links];
    const work = async () => {
      for (let link = queue.shift(); link !== undefined; link = queue.shift()) {
        if (controller.signal.aborted) break;
        await read(link, false, controller.signal);
      }
    };
    for (let nth = 0; nth < APPLIER_LINKS_PARALLEL; nth += 1) void work();
  }

  if (results !== undefined) {
    const entries = Object.entries(results);
    const left = entries.filter(([, { state }]) => state === "waiting" || state === "reading");
    return (
      <div className="applier-stack">
        <p role="status">
          {left.length === 0
            ? "Holt has gone through the links."
            : `Reading ${entries.length === 1 ? "the link" : `${entries.length} links`}, ${left.length} to go. Keep this page open.`}
        </p>
        <ul className="applier-links" aria-label="Links">
          {entries.map(([link, outcome]) => (
            <li key={link} data-state={outcome.state}>
              <span className="applier-link-address">{link}</span>
              <Result
                outcome={outcome}
                onAgain={(anyway) => void read(link, anyway, abortRef.current?.signal)}
              />
            </li>
          ))}
        </ul>
        <div className="applier-actions">
          <button type="button" className="btn-secondary" onClick={close}>
            {left.length === 0 ? "Done" : "Close"}
          </button>
          {left.length === 0 && (
            <button
              type="button"
              className="btn-quiet"
              onClick={() => {
                setText("");
                setResults(undefined);
              }}
            >
              Add more links
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <form className="applier-stack" noValidate onSubmit={submit} aria-label="Add from links">
      <label className="applier-field">
        Links to the postings
        <textarea
          className="text-field"
          rows={4}
          autoFocus
          required
          inputMode="url"
          spellCheck={false}
          placeholder="https://"
          aria-describedby="add-links-hint"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
        />
      </label>
      <p className="field-hint" id="add-links-hint">
        One on each line. Holt opens each page once, without signing in, and keeps the posting as
        text. It has no login on LinkedIn or Handshake: paste the text of those.
      </p>
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <div className="applier-actions">
        <button className="btn-primary" disabled={links.length === 0}>
          {links.length > 1 ? `Read ${links.length} links` : "Read the link"}
        </button>
        <button type="button" className="btn-quiet" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
