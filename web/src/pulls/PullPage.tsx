/**
 * One followed pull request: whose turn it is, what people wrote, and the code with their
 * comments below the lines they are about. All of it is GitHub's text: Markdown goes through
 * GithubMarkdown and the rest is plain text. Holt sends nothing to GitHub from here.
 */
import { isActiveSessionStatus, type PullDetailResponse, type SessionDto } from "@holt/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ApiResponseError,
  fetchProjects,
  fetchPull,
  postProject,
  postPull,
  postPullUnfollow,
  UnauthorizedError,
} from "../api.js";
import { Conversation } from "../github/Conversation.js";
import { LoadError } from "../components/LoadError.js";
import { useReturn } from "../phone.js";
import { canonicalItemKey } from "../pick-helpers.js";
import { relativeTime } from "../relative-time.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { PullFiles } from "./PullFiles.js";
import { turnLabel } from "./PullLists.js";
import "./pulls.css";

/** While the page is open, so that an old turn does not stay on it. */
const REREAD_MS = 120_000;
const SENT = "/picks/sent";

function reasonOf(error: unknown, fallback: string): string {
  return error instanceof ApiResponseError && error.detail ? error.detail : fallback;
}

function sessionStatusBadge(session: SessionDto): string {
  if (session.paused != null) return "Paused";
  if (session.status === "waiting") return "Waiting";
  if (isActiveSessionStatus(session.status)) return "Running";
  return "Ended";
}

function PullView({
  pullKey,
  sessions = [],
  onChanged,
  onUnauthorized,
}: {
  pullKey: string;
  sessions?: readonly SessionDto[];
  onChanged: () => void;
  onUnauthorized: () => void;
}) {
  const navigate = useNavigate();
  const [detail, setDetail] = useState<PullDetailResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState("");
  const [attempt, setAttempt] = useState(0);
  const here = useRef(true);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const loadPull = useCallback(
    (signal: AbortSignal) =>
      void fetchPull(pullKey, { signal }).then(
        (loaded) => {
          if (signal.aborted) return;
          setDetail(loaded);
          setLoadError("");
          // Opening it may have read GitHub again, which the lists do not know yet.
          changed.current();
        },
        (error: unknown) => {
          if (signal.aborted) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else setLoadError(reasonOf(error, "Unable to load the pull request."));
        },
      ),
    [pullKey, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadPull(controller.signal);
    return () => controller.abort();
  }, [loadPull, attempt]);

  const isOpen = detail?.pull.state === "open";
  useEffect(() => {
    if (!isOpen) return undefined;
    const controller = new AbortController();
    const stopPoll = startVisibilityInterval(() => loadPull(controller.signal), REREAD_MS);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [isOpen, loadPull]);

  const reload = () => setAttempt((value) => value + 1);
  const run = (label: string, work: () => Promise<unknown>, failure: string) => {
    setBusy(label);
    setActionError("");
    void work()
      .catch((error: unknown) => {
        if (error instanceof UnauthorizedError) onUnauthorized();
        else if (here.current) setActionError(reasonOf(error, failure));
      })
      .finally(() => {
        if (here.current) setBusy("");
      });
  };

  if (detail === null) {
    return loadError === "" ? (
      <p className="page-lead">Reading the pull request…</p>
    ) : (
      <LoadError message={loadError} onRetry={reload} />
    );
  }
  const { pull, chat, failing, messages } = detail;
  const { about } = detail;
  const said = messages.filter(({ code }) => code === null);
  const talk = { repo: pull.repo, author: about?.description.by ?? null };
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const pickKey = pull.item_key === null ? null : canonicalItemKey(pull.item_key);
  const resumableChat =
    pull.chats
      .map((id) => sessionById.get(id))
      .find(
        (session): session is SessionDto =>
          session !== undefined &&
          (isActiveSessionStatus(session.status) || session.paused != null),
      ) ??
    (pickKey === null
      ? undefined
      : sessions.find(
          (session) =>
            session.kind === "chat" &&
            session.key !== null &&
            canonicalItemKey(session.key) === pickKey &&
            (isActiveSessionStatus(session.status) || session.paused != null),
        ));
  const openChat = (message: string) =>
    run(
      "Preparing the project. The first time, Holt clones it, which can take some minutes.",
      async () => {
        const repo = pull.repo.toLowerCase();
        const project =
          (await fetchProjects()).find((known) => known.repo?.toLowerCase() === repo) ??
          (await postProject({ repo: pull.repo }));
        if (!here.current) return;
        navigate(`/new?project=${encodeURIComponent(project.id)}`, {
          state: {
            prefillMessage: message,
            pull: { key: pull.key, number: pull.number, material: chat?.material },
          },
        });
      },
      "The project could not be prepared.",
    );

  return (
    <>
      <h1 className="page-title pull-title">{pull.title === "" ? pull.key : pull.title}</h1>
      <p className="item-row-meta">
        <span className="meta-part">
          <a href={pull.url} target="_blank" rel="noopener noreferrer nofollow">
            {pull.key} on GitHub
          </a>
        </span>
        <span className="meta-part">
          {pull.checked_at === null
            ? "Not checked yet"
            : `Checked ${relativeTime(pull.checked_at)}`}
        </span>
        {pull.item_key === null ? null : (
          <span className="meta-part">
            <Link to="/picks">Pick {pull.item_key}</Link>
          </span>
        )}
      </p>
      <div className="pull-turn" data-turn={pull.state === "open" ? pull.turn : pull.state}>
        <strong>{turnLabel(pull)}</strong>
        {pull.state === "open" ? <p>{pull.reason}</p> : null}
        {pull.problem === null || pull.problem === pull.reason ? null : (
          <p>The last check did not work: {pull.problem}</p>
        )}
      </div>
      {loadError === "" ? null : (
        <LoadError message={`This page may be old. ${loadError}`} onRetry={reload} />
      )}

      <div className="pick-actions">
        {resumableChat !== undefined ? (
          <Link to={`/work/${resumableChat.id}/chat`} className="btn-primary">
            {resumableChat.paused != null ? "Resume chat" : "Open active chat"}
          </Link>
        ) : null}
        {pull.state !== "open" || chat === null ? null : (
          <>
            <button
              type="button"
              className={resumableChat === undefined ? "btn-primary" : "btn-secondary"}
              disabled={busy !== ""}
              onClick={() => openChat(chat.fix)}
            >
              Work on it in a chat
            </button>
            {chat.reply === null ? null : (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy !== ""}
                onClick={() => openChat(chat.reply ?? "")}
              >
                Draft a reply in a chat
              </button>
            )}
          </>
        )}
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
                  reload();
                },
                "It could not be saved.",
              )
            }
          >
            Needs no answer
          </button>
        ) : null}
        {pull.state === "open" ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy !== ""}
            onClick={() =>
              run(
                "Asking GitHub…",
                async () => {
                  await postPull("/check", { key: pull.key });
                  reload();
                },
                "GitHub could not be asked.",
              )
            }
          >
            Check now
          </button>
        ) : null}
        <button
          type="button"
          className="btn-quiet"
          disabled={busy !== ""}
          onClick={() =>
            run(
              "Taking it off…",
              async () => {
                await postPullUnfollow(pull.key);
                onChanged();
                if (here.current) navigate(SENT);
              },
              "It could not be taken off the list.",
            )
          }
        >
          Stop following
        </button>
      </div>
      {busy === "" ? null : <p role="status">{busy}</p>}
      {actionError === "" ? null : (
        <p className="error-text" role="alert">
          {actionError}
        </p>
      )}
      {pull.state !== "open" || chat === null ? null : (
        <p className="field-hint">{chat.reply_note}</p>
      )}
      {pull.chats.length === 0 ? null : (
        <p className="field-hint">
          Chats about it:{" "}
          {pull.chats.map((id, index) => {
            const linked = sessionById.get(id);
            const label =
              linked === undefined
                ? `Chat ${index + 1}`
                : `${linked.title ?? `Chat ${index + 1}`} (${sessionStatusBadge(linked)})`;
            return (
              <span key={id}>
                {index === 0 ? "" : ", "}
                <Link to={`/work/${id}/chat`}>{label}</Link>
              </span>
            );
          })}
        </p>
      )}

      <div className="pull-columns">
        <section aria-labelledby="pull-talk-heading">
          {failing.length === 0 ? null : (
            <div className="pull-failing">
              <h2 className="feed-section-title">Checks that failed</h2>
              <ul>
                {failing.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
              <a href={`${pull.url}/checks`} target="_blank" rel="noopener noreferrer nofollow">
                See why on GitHub
              </a>
            </div>
          )}
          <h2 id="pull-talk-heading" className="feed-section-title">
            Conversation
          </h2>
          {detail.messages_cut ? <p className="field-hint">Older messages are on GitHub.</p> : null}
          {said.length === 0 && about === null ? (
            <p className="page-lead">
              {pull.checked_at === null
                ? "Holt has not read it yet."
                : "Nobody has written anything yet."}
            </p>
          ) : (
            <Conversation
              messages={about === null ? said : [about.description, ...said]}
              talk={talk}
            />
          )}
        </section>
        <div>
          <h2 className="feed-section-title">Files changed</h2>
          <PullFiles detail={detail} talk={talk} />
        </div>
      </div>
    </>
  );
}

export function PullPage(props: {
  sessions?: readonly SessionDto[];
  onChanged: () => void;
  onUnauthorized: () => void;
}) {
  const { owner = "", repo = "", number = "" } = useParams();
  const key = `${owner}/${repo}#${number}`;
  const leave = useReturn(SENT);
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
          All sent pull requests
        </Link>
      </p>
      {/* A page of its own for each: nothing carries over. */}
      <PullView key={key} pullKey={key} {...props} />
    </section>
  );
}
