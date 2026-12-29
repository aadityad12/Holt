import type { PullDto, PullTurn } from "@holt/shared";
import { Link } from "react-router-dom";
import { OPENED } from "../phone.js";
import { relativeTime } from "../relative-time.js";
import { pullPath, type PullsState } from "./use-pulls.js";
import "./pulls.css";

/** What needs the owner first. */
export const SENT: readonly { turn: PullTurn; label: string }[] = [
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

export function PullRow({ pull, inSent = false }: { pull: PullDto; inSent?: boolean }) {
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
