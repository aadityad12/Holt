/** The pull requests Scout follows, as lists: what is sent, and what is done. */
import type { PullDto, ScoutSummaryResponse } from "@holt/shared";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, postPull, UnauthorizedError } from "../api.js";
import { LoadError } from "../components/LoadError.js";
import { ScoutNotConnected } from "../components/ScoutNotConnected.js";
import { OPENED } from "../phone.js";
import { relativeTime } from "../relative-time.js";
import { pullPath, TURNS, turnLabel, type PullsState } from "./use-pulls.js";
import "./pulls.css";

/** When it began to be the owner's turn, or when it ended. */
function whenLabel(pull: PullDto): string | undefined {
  if (pull.finished_at !== null) {
    return `${turnLabel(pull)} ${relativeTime(pull.finished_at)}`;
  }
  return pull.since === null ? undefined : `Waiting since ${relativeTime(pull.since)}`;
}

function PullRow({ pull, inSent }: { pull: PullDto; inSent: boolean }) {
  const when = whenLabel(pull);
  return (
    <article className="card session-row">
      <div className="session-row-main">
        <h3 className="feed-card-title">
          <Link
            to={pullPath(pull)}
            className="session-row-link"
            {...(inSent ? { state: OPENED } : {})}
          >
            {pull.title === "" ? pull.key : pull.title}
          </Link>
        </h3>
        {pull.state === "open" ? <p className="pull-reason">{pull.reason}</p> : null}
        <p className="item-row-meta">
          <span className="meta-part">{pull.key}</span>
          {when === undefined ? null : <span className="meta-part">{when}</span>}
        </p>
      </div>
    </article>
  );
}

function PullSection({
  label,
  pulls,
  inSent,
}: {
  label: string;
  pulls: readonly PullDto[];
  /** Whether it is on the page that a pull request leads back to. */
  inSent: boolean;
}) {
  const id = useId();
  return (
    <section className="feed-section" aria-labelledby={id}>
      <div className="feed-section-head">
        <h2 id={id} className="feed-section-title">
          {label}
        </h2>
        <span className="feed-section-count">{pulls.length}</span>
      </div>
      <div className="row-list">
        {pulls.map((pull) => (
          <PullRow key={pull.key} pull={pull} inSent={inSent} />
        ))}
      </div>
    </section>
  );
}

function AddPull({ onAdded, onUnauthorized }: { onAdded: () => void; onUnauthorized: () => void }) {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="pull-add"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        void postPull("", { link: link.trim() })
          .then(
            () => {
              setLink("");
              onAdded();
            },
            (failure: unknown) => {
              if (failure instanceof UnauthorizedError) onUnauthorized();
              else {
                setError(
                  failure instanceof ApiResponseError && failure.detail
                    ? failure.detail
                    : "The pull request could not be added.",
                );
              }
            },
          )
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor="pull-link">Follow another pull request of yours</label>
      <div className="pull-add-line">
        <input
          id="pull-link"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://github.com/owner/repo/pull/12"
          value={link}
          onChange={(event) => setLink(event.target.value)}
        />
        <button type="submit" className="btn-secondary" disabled={busy || link.trim() === ""}>
          {busy ? "Asking GitHub…" : "Add"}
        </button>
      </div>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function PullLists({
  view,
  pulls: { data, failed, refresh },
  scout,
  onUnauthorized,
}: {
  view: "sent" | "merged";
  pulls: PullsState;
  scout: ScoutSummaryResponse | null;
  onUnauthorized: () => void;
}) {
  if (data === null) {
    return failed ? (
      <LoadError message="Unable to load your pull requests." onRetry={refresh} />
    ) : (
      <p className="page-lead">Loading your pull requests…</p>
    );
  }
  if (!data.available) {
    return scout?.not_connected === undefined ? (
      <p className="page-lead">Holt follows pull requests once Scout is connected.</p>
    ) : (
      <ScoutNotConnected {...scout.not_connected} />
    );
  }
  const sections =
    view === "sent"
      ? TURNS.map(({ turn, label }) => ({
          label,
          pulls: data.pulls.filter((pull) => pull.state === "open" && pull.turn === turn),
        }))
      : [
          { label: "Merged", pulls: data.pulls.filter(({ state }) => state === "merged") },
          {
            label: "Closed without merging",
            pulls: data.pulls.filter(({ state }) => state === "closed"),
          },
        ];
  const shown = sections.filter(({ pulls }) => pulls.length > 0);
  return (
    <div className="pick-list pull-lists">
      {failed ? (
        <LoadError message="This list is old: Holt could not load it again." onRetry={refresh} />
      ) : null}
      {shown.length > 0 ? (
        shown.map(({ label, pulls }) => (
          <PullSection key={label} label={label} pulls={pulls} inSent={view === "sent"} />
        ))
      ) : (
        <div className="card">
          <h2>{view === "sent" ? "No open pull requests" : "Nothing merged yet"}</h2>
          <p className="page-lead">
            {view === "sent"
              ? "What you send shows up here, with whose turn it is."
              : "A pull request moves here once it is merged or closed."}
          </p>
        </div>
      )}
      {view === "sent" ? <AddPull onAdded={refresh} onUnauthorized={onUnauthorized} /> : null}
    </div>
  );
}
