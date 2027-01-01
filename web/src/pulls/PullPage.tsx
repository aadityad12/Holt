/** The page of one followed pull request. What is begun here goes on in the chat it already has. */
import type { PullDto, SessionDto } from "@holt/shared";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useReturn } from "../phone.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { chatOfPull } from "../scout/repos.js";
import { canGoOn, startHandoff, type Handoff } from "./handoff.js";
import { Pull } from "./Pull.js";
import type { PullsState } from "./use-pulls.js";

const SENT = "/picks/sent";

export function PullPage({
  pulls,
  sessions,
  onUnauthorized,
}: {
  pulls: PullsState;
  sessions: readonly SessionDto[];
  onUnauthorized: () => void;
}) {
  const { owner = "", repo = "", number = "" } = useParams();
  const key = `${owner}/${repo}#${number}`;
  const navigate = useNavigate();
  const leave = useReturn(SENT);
  const [fresh, setFresh] = useState<string | null>(null);
  const known = pulls.data?.pulls.find((pull) => pull.key.toLowerCase() === key.toLowerCase());
  const last = known === undefined ? undefined : chatOfPull(known, sessions);
  const chat = last !== undefined && canGoOn(last) ? last : undefined;
  const isFresh = chat === undefined || fresh === key;
  const others = (known?.chats ?? [])
    .filter((id) => isFresh || id !== chat.id)
    .flatMap((id) => sessions.find((session) => session.id === id) ?? []);
  const hand = async (pull: PullDto, handoff: Handoff) => {
    if (isFresh) return startHandoff(pull, handoff, navigate);
    navigate(sessionWorkPath(chat), { state: { handoff } });
  };
  return (
    <section className="pull-page">
      <p className="pull-back">
        <Link
          to={SENT}
          onClick={(event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            leave();
          }}
        >
          All pull requests
        </Link>
      </p>
      <Pull
        // A page of its own for each: nothing carries over.
        key={key}
        pullKey={key}
        known={known}
        page
        onHandoff={hand}
        onChanged={pulls.refresh}
        onUnfollowed={() => navigate(SENT)}
        onUnauthorized={onUnauthorized}
      >
        {chat === undefined ? null : (
          <p className="pull-chat">
            {isFresh ? (
              "Opens a new chat. "
            ) : (
              <>
                Goes on in <Link to={sessionWorkPath(chat)}>{chat.title ?? "its chat"}</Link>.{" "}
              </>
            )}
            <button type="button" onClick={() => setFresh(isFresh ? null : key)}>
              {isFresh ? "Use its chat" : "Use a new chat"}
            </button>
          </p>
        )}
        {others.length === 0 ? null : (
          <p className="pull-chat">
            {isFresh ? "Chats about it: " : "Other chats about it: "}
            {others.map((session, index) => (
              <span key={session.id}>
                {index === 0 ? "" : ", "}
                <Link to={sessionWorkPath(session)}>{session.title ?? `Chat ${index + 1}`}</Link>
              </span>
            ))}
          </p>
        )}
      </Pull>
    </section>
  );
}
