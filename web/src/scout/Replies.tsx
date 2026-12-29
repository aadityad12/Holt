/** What came back on the owner's pull requests. A row leads to the chat it was worked on in. */
import type { PullDto, PullTurn, SessionDto } from "@holt/shared";
import { Link } from "react-router-dom";
import { LoadError } from "../components/LoadError.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { pullPath, type PullsState } from "../pulls/use-pulls.js";
import { relativeTime } from "../relative-time.js";
import { chatOfPull } from "./repos.js";

const GROUPS: readonly { turn: PullTurn; label: string }[] = [
  { turn: "you", label: "Your turn" },
  { turn: "checks", label: "Checks failed" },
  { turn: "maintainer", label: "Waiting for the maintainer" },
  { turn: "unknown", label: "Not checked" },
];

function ReplyRow({ pull, chat }: { pull: PullDto; chat: SessionDto | undefined }) {
  const title = pull.title === "" ? pull.key : pull.title;
  return (
    <li className="reply-row" data-turn={pull.turn}>
      <h4>
        {chat === undefined ? (
          <Link to={pullPath(pull)}>{title}</Link>
        ) : (
          <Link to={sessionWorkPath(chat)} state={{ context: "pull" }}>
            {title}
          </Link>
        )}
      </h4>
      <p className="reply-reason">{pull.reason}</p>
      <p className="reply-meta">
        <span>{pull.key}</span>
        {pull.since === null ? null : <span>{relativeTime(pull.since)}</span>}
        {chat === undefined ? <span>No chat yet</span> : <Link to={pullPath(pull)}>Details</Link>}
      </p>
    </li>
  );
}

export function Replies({
  pulls: { data, failed, refresh },
  sessions,
  heading: Heading = "h2",
}: {
  pulls: PullsState;
  sessions: readonly SessionDto[];
  /** `h1` where they are the page. */
  heading?: "h1" | "h2";
}) {
  const open = data?.pulls.filter(({ state }) => state === "open") ?? [];
  return (
    <section className="scout-column" aria-labelledby="replies-heading">
      <div className="scout-column-head">
        <Heading id="replies-heading">Replies</Heading>
        <Link to="/picks/sent">All pull requests</Link>
      </div>
      {failed ? <LoadError message="Unable to load your pull requests." onRetry={refresh} /> : null}
      {data === null ? (
        failed ? null : (
          <p className="page-lead">Loading your pull requests…</p>
        )
      ) : open.length === 0 ? (
        <p className="scout-empty">
          {data.available
            ? "No open pull requests. What maintainers answer to yours shows up here."
            : "Holt follows your pull requests once Scout is connected."}
        </p>
      ) : (
        GROUPS.map(({ turn, label }) => {
          const some = open.filter((pull) => (pull.turn ?? "unknown") === turn);
          return some.length === 0 ? null : (
            <section key={turn} className="reply-group" aria-label={label}>
              <h3>
                {label} <span>{some.length}</span>
              </h3>
              <ul>
                {some.map((pull) => (
                  <ReplyRow key={pull.key} pull={pull} chat={chatOfPull(pull, sessions)} />
                ))}
              </ul>
            </section>
          );
        })
      )}
    </section>
  );
}
