/**
 * `/arena/:id/vote`: two results side by side. Which setup made which is not asked of the server,
 * nor shown, before the vote is in.
 */
import type { ArenaMatchDetailDto, ArenaVote, ArenaVoteResponse } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import {
  ApiResponseError,
  fetchArenaBallot,
  fetchArenaMatch,
  fetchArenaTask,
  voteArenaBallot,
} from "../api.js";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { contendersOf } from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  DOLLARS_NOTE,
  ErrorText,
  Unloaded,
  useAction,
  useLoad,
  type AuthProps,
} from "./common.js";
import { CodeView, PlainText } from "./evidence.js";
import { formatDollars, orUnknown, plural, runCost, setupKey, taskTitle } from "./format.js";
import { RunState } from "./MatchPage.js";

/** What both were asked to do: without it, nobody can say which did it better. */
function Request({ taskId, onUnauthorized }: AuthProps & { taskId: string }) {
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaTask(taskId, { signal, onUnauthorized }),
    [taskId, onUnauthorized],
  );
  const { data, failure } = useLoad(load);
  return (
    <details className="arena-request">
      <summary>What they were told to do</summary>
      {data !== undefined ? (
        <div className="arena-paper">
          <SafeMarkdown showHtml>{data.instructions}</SafeMarkdown>
        </div>
      ) : (
        <p className="arena-note">
          {failure === undefined
            ? "Loading…"
            : failure instanceof ApiResponseError && failure.status === 404
              ? "The task was deleted, and its text with it."
              : "The text could not be loaded. Reload the page to try again."}
        </p>
      )}
    </details>
  );
}

const VOTES: readonly { vote: ArenaVote; label: string; key: string }[] = [
  { vote: "left", label: "Left is better", key: "L" },
  { vote: "tie", label: "About the same", key: "S" },
  { vote: "right", label: "Right is better", key: "R" },
];
const SIDES = ["left", "right"] as const;
const CHOSEN: Record<ArenaVote, string> = {
  left: "You chose left.",
  right: "You chose right.",
  tie: "You found them about the same.",
};

export function VotePage({ catalog, matches, onUnauthorized }: PageProps) {
  const { id = "" } = useParams<{ id: string }>();
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaBallot(id, { signal, onUnauthorized }),
    [id, onUnauthorized],
  );
  const loaded = useLoad(load);
  const { data, reload } = loaded;
  const [part, setPart] = useState<"code" | "answer">("code");
  const [side, setSide] = useState<(typeof SIDES)[number]>("left");
  const [told, setTold] = useState<{
    ballot: string;
    answer: ArenaVoteResponse;
    match: ArenaMatchDetailDto;
  }>();
  const { busy, error, setError, run } = useAction();
  const ballot = data?.ballot ?? undefined;
  const reveal = told !== undefined && told.ballot === ballot?.id ? told : undefined;
  const taskId = matches.data?.matches.find((match) => match.id === id)?.task_id;
  const isOpen = ballot !== undefined && reveal === undefined && !busy;

  const cast = (vote: ArenaVote) => {
    if (!isOpen) return;
    run(async () => {
      const answer = await voteArenaBallot(ballot.id, vote, { onUnauthorized });
      matches.reload();
      const names = await fetchArenaMatch(id, { onUnauthorized }).catch(() => undefined);
      if (names === undefined) {
        setError("Your vote is saved, but Holt could not load which setups these were.");
        reload();
      } else setTold({ ballot: ballot.id, answer, match: names.match });
    }, "Unable to save your vote.");
  };
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      if (
        event.target instanceof Element &&
        event.target.closest("input, textarea, select, dialog")
      )
        return;
      const picked = VOTES.find(({ key }) => key === event.key.toUpperCase());
      if (picked !== undefined) cast(picked.vote);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const back = { to: `/arena/${id}`, label: "Match" };
  if (data === undefined) return <Unloaded what="vote" back={back} loaded={loaded} />;
  if (ballot === undefined) {
    return (
      <section aria-labelledby="arena-vote">
        <BackLink {...back} />
        <h1 id="arena-vote" className="page-title">
          Nothing left to vote on
        </h1>
        <p className="page-lead">You have compared every pair of this match.</p>
        <ArenaLink to={`/arena/${id}`} className="btn-primary">
          See the match
        </ArenaLink>
      </section>
    );
  }

  const contenders = reveal === undefined ? [] : contendersOf(reveal.match, catalog.recipes);
  const reveals = (which: (typeof SIDES)[number]) => {
    const runId = reveal?.answer[which === "left" ? "left_run_id" : "right_run_id"];
    const found = reveal?.match.runs.find((entry) => entry.id === runId);
    return found === undefined
      ? undefined
      : { run: found, name: contenders.find(({ key }) => key === setupKey(found))!.name };
  };
  return (
    <section className="arena-stack arena-vote" aria-labelledby="arena-vote">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-vote" className="page-title">
            Which result is better?
          </h1>
          <div className="arena-segments" role="group" aria-label="What to compare">
            <button type="button" aria-pressed={part === "code"} onClick={() => setPart("code")}>
              Code
            </button>
            <button
              type="button"
              aria-pressed={part === "answer"}
              onClick={() => setPart("answer")}
            >
              Answer
            </button>
          </div>
        </div>
        <p className="arena-meta">
          {taskId === undefined ? null : <strong>{taskTitle(taskId, catalog.tasks)}. </strong>}
          Two setups did this task. You see who made which after your vote.{" "}
          {plural(reveal?.answer.remaining ?? data.remaining, "pair")} to go.
        </p>
        {taskId === undefined ? null : <Request taskId={taskId} onUnauthorized={onUnauthorized} />}
      </div>
      <div className="arena-segments arena-phone-only" role="group" aria-label="Side">
        {SIDES.map((which) => (
          <button
            key={which}
            type="button"
            aria-pressed={side === which}
            onClick={() => setSide(which)}
          >
            {which === "left" ? "Left" : "Right"}
          </button>
        ))}
      </div>
      <div className="arena-sides" data-side={side}>
        {SIDES.map((which) => {
          const result = ballot[which];
          const known = reveals(which);
          return (
            <section key={which} data-which={which} aria-labelledby={`arena-side-${which}`}>
              <h2 id={`arena-side-${which}`}>
                {which === "left" ? "Left" : "Right"}
                {known === undefined ? null : `: ${known.name}`}
              </h2>
              {part === "code" ? (
                <CodeView diff={result.diff} isCut={result.diff_cut} />
              ) : result.answer === "" ? (
                <p className="arena-quiet">It ended without a message.</p>
              ) : (
                <PlainText text={result.answer} />
              )}
            </section>
          );
        })}
      </div>
      <div className="arena-vote-bar">
        <ErrorText>{error}</ErrorText>
        {reveal === undefined ? (
          <div className="arena-votes" role="group" aria-label="Your vote">
            {VOTES.map(({ vote, label, key }) => (
              <button
                key={vote}
                type="button"
                className="btn-secondary"
                disabled={busy}
                aria-keyshortcuts={key}
                onClick={() => cast(vote)}
              >
                {label}
                <kbd aria-hidden="true">{key}</kbd>
              </button>
            ))}
          </div>
        ) : (
          <div className="arena-reveal" role="status">
            <div>
              <p>
                <strong>{CHOSEN[reveal.answer.vote]}</strong>
              </p>
              <ul className="arena-inline">
                {SIDES.map((which) => {
                  const known = reveals(which);
                  return known === undefined ? null : (
                    <li key={which}>
                      {which === "left" ? "Left" : "Right"} was <strong>{known.name}</strong>:{" "}
                      <RunState run={known.run} />, {orUnknown(runCost(known.run), formatDollars)}
                    </li>
                  );
                })}
              </ul>
              <p className="arena-note">{DOLLARS_NOTE}</p>
            </div>
            {reveal.answer.remaining > 0 ? (
              <button type="button" className="btn-primary" onClick={reload}>
                Next pair
              </button>
            ) : (
              <ArenaLink to={`/arena/${id}`} className="btn-primary">
                See the match
              </ArenaLink>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
