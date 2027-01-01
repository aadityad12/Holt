/**
 * One pull request, on its page and beside a chat: what GitHub shows, and for one that is followed
 * what is asked of the owner and what can be done about it. Holt sends nothing to GitHub from here.
 */
import type { PullDetailResponse, PullDto, PullMessage, PullTask } from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ApiResponseError, postPull, UnauthorizedError } from "../api.js";
import { fetchPull, postPullUnfollow } from "../api/pulls.js";
import { LoadError } from "../components/LoadError.js";
import type { Place } from "../github/Conversation.js";
import { PullView } from "../github/PullView.js";
import { quoteOf } from "../github/quote.js";
import { relativeTime } from "../relative-time.js";
import { useReading } from "../use-reading.js";
import { reviewHandoff, startHandoff, type Handoff } from "./handoff.js";
import { turnLabel } from "./use-pulls.js";
import "./pulls.css";

export function Pull({
  pullKey,
  known,
  page = false,
  reviewed,
  onHandoff,
  onGoTo,
  onChanged,
  onUnfollowed,
  onUnauthorized,
  children,
}: {
  pullKey: string;
  /** What the list says of it, until it is read. */
  known?: PullDto | undefined;
  /** It is a page, and its title the heading of it. */
  page?: boolean;
  /** The commit that the chat beside it reviews. */
  reviewed?: string | undefined;
  /** Puts something into a chat. */
  onHandoff: (pull: PullDto, handoff: Handoff) => Promise<void> | void;
  onGoTo?: ((place: Place) => void) | undefined;
  /** What the lists say of it may have changed. */
  onChanged?: (() => void) | undefined;
  onUnfollowed?: (() => void) | undefined;
  onUnauthorized: () => void;
  /** Below the buttons: where their chat is. */
  children?: ReactNode;
}) {
  const navigate = useNavigate();
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const read = useCallback(
    async (signal: AbortSignal) => {
      const found = await fetchPull(pullKey, { signal });
      // Opening it may have read GitHub again, which the lists do not know yet.
      if (!signal.aborted) changed.current?.();
      return found;
    },
    [pullKey],
  );
  const { value: detail, error, again } = useReading<PullDetailResponse>(read, onUnauthorized);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const pull = detail?.pull ?? known;
  if (pull === undefined) {
    return error === "" ? (
      <p className="page-lead">Reading the pull request…</p>
    ) : (
      <LoadError message={error} onRetry={again} />
    );
  }

  const run = (label: string, work: () => Promise<unknown>, failure: string) => {
    setBusy(label);
    setProblem("");
    void work()
      .catch((error: unknown) => {
        if (error instanceof UnauthorizedError) onUnauthorized();
        else if (here.current) {
          setProblem(error instanceof ApiResponseError && error.detail ? error.detail : failure);
        }
      })
      .finally(() => {
        if (here.current) setBusy("");
      });
  };
  const hand = (handoff: Omit<Handoff, "key" | "number">) =>
    run(
      "Preparing the project. The first time, Holt clones it, which can take some minutes.",
      async () => onHandoff(pull, { key: pull.key, number: pull.number, ...handoff }),
      "The chat could not be prepared.",
    );
  const followed = detail?.followed ?? known !== undefined;
  const chat = detail?.chat ?? null;
  const commit = detail?.commit ?? null;
  const canReview = commit !== null && pull.state === "open" && commit !== reviewed;
  const review = () =>
    run(
      "Reading the pull request and preparing the project. The first time, Holt clones it, which can take some minutes.",
      async () => startHandoff(pull, await reviewHandoff(pull.key), navigate),
      "The chat could not be prepared.",
    );
  const give = (task: PullTask, level: "read" | "full") =>
    hand({ ...task, level, material: chat?.material });
  const ask = (message: PullMessage) =>
    hand({
      message: quoteOf(message, pull.key),
      title: `Ask #${pull.number}: ${pull.title}`.slice(0, 120),
    });

  return (
    <PullView
      pull={pull}
      detail={detail}
      heading={page ? "h1" : "h3"}
      onQuote={ask}
      onGoTo={onGoTo}
      onFix={(task) => give(task, "full")}
    >
      {!followed ? null : (
        <div className="pull-turn" data-turn={pull.state === "open" ? pull.turn : pull.state}>
          <strong>{turnLabel(pull)}</strong>
          {pull.state === "open" ? <p>{pull.reason}</p> : null}
          {pull.problem === null || pull.problem === pull.reason ? null : (
            <p>The last check did not work: {pull.problem}</p>
          )}
        </div>
      )}
      {canReview && reviewed !== undefined ? (
        <p className="pull-chat">It has new commits since this review began.</p>
      ) : null}
      {error === "" ? null : <LoadError message={`This may be old. ${error}`} onRetry={again} />}
      {chat === null && !pull.can_settle && !canReview ? null : (
        <div className="pull-actions">
          {chat === null ? null : (
            <button
              type="button"
              className="btn-primary"
              disabled={busy !== ""}
              onClick={() => give(chat.fix, "full")}
            >
              Work on it
            </button>
          )}
          {chat === null || chat.reply === null ? null : (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy !== ""}
              onClick={() => give(chat.reply!, "read")}
            >
              Draft a reply
            </button>
          )}
          {canReview ? (
            <button type="button" className="btn-secondary" disabled={busy !== ""} onClick={review}>
              {reviewed === undefined ? "Review it" : "Review the newest code"}
            </button>
          ) : null}
          {pull.can_settle && pull.checked_at !== null ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy !== ""}
              onClick={() =>
                run(
                  "Saving…",
                  async () => {
                    await postPull("/settle", { key: pull.key, seen_at: pull.checked_at });
                    again();
                  },
                  "It could not be saved.",
                )
              }
            >
              Needs no answer
            </button>
          ) : null}
        </div>
      )}
      {chat === null ? null : <p className="pull-chat">{chat.reply_note}</p>}
      {chat === null ? null : children}
      {busy === "" ? null : <p role="status">{busy}</p>}
      {problem === "" ? null : (
        <p className="error-text" role="alert">
          {problem}
        </p>
      )}
      <p className="pull-checked">
        {pull.checked_at === null ? "Not checked yet" : `Checked ${relativeTime(pull.checked_at)}`}
        {pull.state !== "open" || !followed ? null : (
          <button
            type="button"
            disabled={busy !== ""}
            onClick={() =>
              run(
                "Asking GitHub…",
                async () => {
                  await postPull("/check", { key: pull.key });
                  again();
                },
                "GitHub could not be asked.",
              )
            }
          >
            Check now
          </button>
        )}
        {!followed ? null : (
          <button
            type="button"
            disabled={busy !== ""}
            onClick={() =>
              run(
                "Taking it off…",
                async () => {
                  await postPullUnfollow(pull.key);
                  changed.current?.();
                  if (here.current) onUnfollowed?.();
                },
                "It could not be taken off the list.",
              )
            }
          >
            Stop following
          </button>
        )}
      </p>
    </PullView>
  );
}
