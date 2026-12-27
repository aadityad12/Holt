/** The pull requests Scout follows, as lists: what is sent, what is done, and what needs the owner. */
import type { PullDto, PullTurn, ScoutSummaryResponse } from "@holt/shared";
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, postPull, UnauthorizedError } from "../api.js";
import { LoadError } from "../components/LoadError.js";
import { ScoutNotConnected } from "../components/ScoutNotConnected.js";
import { OPENED } from "../phone.js";
import { relativeTime } from "../relative-time.js";
import { pullPath, type PullsState } from "./use-pulls.js";
import "./pulls.css";

/** What needs the owner first. */
const SENT: readonly { turn: PullTurn; label: string }[] = [
  { turn: "you", label: "Your turn" },
  { turn: "checks", label: "Checks failed" },
  { turn: "unknown", label: "Not checked" },
  { turn: "maintainer", label: "The maintainer's turn" },
];
const HOME_LIMIT = 5;

export function turnLabel(pull: PullDto): string {
  if (pull.state !== "open") return pull.state === "merged" ? "Merged" : "Closed";
  return SENT.find(({ turn }) => turn === pull.turn)?.label ?? "Not checked";
}

/** When it began to be the owner's turn, or when it ended. */
function whenLabel(pull: PullDto): string | undefined {
  if (pull.finished_at !== null) {
    return `${turnLabel(pull)} ${relativeTime(pull.finished_at)}`;
  }
  return pull.since === null ? undefined : `Waiting since ${relativeTime(pull.since)}`;
}

function PullRow({ pull, inSent = false }: { pull: PullDto; inSent?: boolean }) {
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
      ? SENT.map(({ turn, label }) => ({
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

/** The short list below a new chat. Nothing at all when nothing waits for the owner. */
export function NeedsYou({ pulls: { data, failed } }: { pulls: PullsState }) {
  if (data === null) return null;
  const open = data.pulls.filter(({ state }) => state === "open");
  // A list that could not be loaded again may no longer be true.
  // Maintainer questions come first, followed by PRs with failing checks.
  const mine = failed
    ? []
    : [
        ...open.filter(({ turn }) => turn === "you"),
        ...open.filter(({ turn }) => turn === "checks"),
      ];
  const unknown = failed ? open.length : open.filter(({ turn }) => turn === "unknown").length;
  if (mine.length === 0 && unknown === 0) return null;
  return (
    <section className="needs-you" aria-labelledby="needs-you-heading">
      <h2 id="needs-you-heading" className="feed-section-title">
        Needs you
      </h2>
      {mine.length === 0 ? null : (
        <div className="row-list">
          {mine.slice(0, HOME_LIMIT).map((pull) => (
            <PullRow key={pull.key} pull={pull} />
          ))}
        </div>
      )}
      {unknown === 0 ? null : (
        <p className="field-hint">
          {unknown === 1 ? "1 pull request" : `${unknown} pull requests`} could not be checked, so
          something may be missing here.
        </p>
      )}
      {mine.length > HOME_LIMIT || unknown > 0 ? (
        <p className="pull-back">
          <Link to="/picks/sent">See all pull requests</Link>
        </p>
      ) : null}
    </section>
  );
}
