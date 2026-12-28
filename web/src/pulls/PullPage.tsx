/**
 * One followed pull request: whose turn it is, what people wrote, and the code with their
 * comments below the lines they are about. All of it is GitHub's text: Markdown goes through
 * SafeMarkdown and the rest is plain text. Holt sends nothing to GitHub from here.
 */
import {
  isActiveSessionStatus,
  type PullDetailResponse,
  type PullFile,
  type PullMessage,
  type SessionDto,
} from "@holt/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { CodeLines } from "../changes/Changes.js";
import { diffLines, type ChangeLine } from "../changes/lines.js";
import { LoadError } from "../components/LoadError.js";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { useReturn } from "../phone.js";
import { canonicalItemKey } from "../pick-helpers.js";
import { relativeTime } from "../relative-time.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { turnLabel } from "./PullLists.js";
import "./pulls.css";

/** While the page is open, so that an old turn does not stay on it. */
const REREAD_MS = 120_000;
/** Of the lines a comment was written about, when they are not in the pull request any more. */
const HUNK_LINES = 8;
const SENT = "/picks/sent";

const VERDICT = {
  approved: "approved it",
  changes: "asked for changes",
  comment: "reviewed it",
  dismissed: "reviewed it, and the review was dismissed",
};

function Message({ message }: { message: PullMessage }) {
  const name = message.by === null ? "Somebody" : `@${message.by}`;
  const head = (
    <>
      <strong>{name}</strong>{" "}
      {message.who === "you" ? "(you) " : message.who === "bot" ? "(bot) " : ""}
      {message.verdict === null ? "" : `${VERDICT[message.verdict]} `}
      <a href={message.url} target="_blank" rel="noopener noreferrer nofollow">
        {relativeTime(message.at)}
      </a>
    </>
  );
  const body =
    message.body.trim() === "" ? null : (
      <div className="pull-message-body">
        <SafeMarkdown>{message.body}</SafeMarkdown>
        {message.cut ? <p className="field-hint">The rest is on GitHub.</p> : null}
      </div>
    );
  // Bots write long and need no answer: their text is there when it is asked for.
  return message.who === "bot" && body !== null ? (
    <details className="pull-message">
      <summary>{head}</summary>
      {body}
    </details>
  ) : (
    <article className="pull-message" data-who={message.who}>
      <p className="pull-message-head">{head}</p>
      {body}
    </article>
  );
}

/** The comments on one place in the code, the first one first. */
type Thread = readonly [PullMessage, ...PullMessage[]];

function threadsOf(messages: readonly PullMessage[]): Thread[] {
  const threads = new Map<string, [PullMessage, ...PullMessage[]]>();
  for (const message of messages) {
    if (message.code === null) continue;
    const thread = threads.get(message.code.thread);
    if (thread === undefined) threads.set(message.code.thread, [message]);
    else thread.push(message);
  }
  return [...threads.values()];
}

/** Whether a line of the diff is the one a thread is about. */
function isAt({ code }: PullMessage, line: ChangeLine): boolean {
  if (code === null || code.line === null || line.kind === "hunk" || line.kind === "note") {
    return false;
  }
  return code.side === "new"
    ? line.new === code.line
    : line.old === code.line && line.kind !== "add";
}

function ThreadBox({ thread, withCode = false }: { thread: Thread; withCode?: boolean }) {
  const { code } = thread[0];
  const lines = useMemo(() => diffLines(code?.hunk ?? "").slice(-HUNK_LINES), [code?.hunk]);
  return (
    <div className="pull-thread">
      {withCode && lines.length > 0 ? (
        <CodeLines path={code?.path ?? ""} lines={lines} label="The lines it is about" />
      ) : null}
      {thread.map((message) => (
        <Message key={message.id} message={message} />
      ))}
    </div>
  );
}

function FileBox({ file, threads }: { file: PullFile; threads: readonly Thread[] }) {
  const [open, setOpen] = useState(threads.length > 0);
  const lines = useMemo(() => diffLines(file.patch ?? ""), [file.patch]);
  const { placed, loose } = useMemo(() => {
    const placed = threads.filter(([first]) => lines.some((line) => isAt(first, line)));
    return { placed, loose: threads.filter((thread) => !placed.includes(thread)) };
  }, [threads, lines]);
  const after = useCallback(
    (line: ChangeLine) =>
      placed
        .filter(([first]) => isAt(first, line))
        .map((thread) => <ThreadBox key={thread[0].id} thread={thread} />),
    [placed],
  );
  const count = threads.reduce((total, thread) => total + thread.length, 0);
  return (
    <li className="changes-file">
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="changes-file-row">
          <span className="changes-file-path">
            {file.old_path === null ? null : (
              <>
                <bdi>{file.old_path}</bdi> →{" "}
              </>
            )}
            <bdi>{file.path}</bdi>
          </span>
          {count === 0 ? null : (
            <span className="pull-file-comments">
              {count === 1 ? "1 comment" : `${count} comments`}
            </span>
          )}
          <span className="changes-counts">
            <span className="changes-added">+{file.added}</span>{" "}
            <span className="changes-removed">−{file.removed}</span>
          </span>
        </summary>
        {open ? (
          <>
            {loose.length === 0 ? null : (
              <div className="pull-loose">
                <p className="field-hint">These lines have changed since:</p>
                {loose.map((thread) => (
                  <ThreadBox key={thread[0].id} thread={thread} withCode />
                ))}
              </div>
            )}
            {lines.length === 0 ? (
              <p className="changes-message">
                {file.patch === null ? "This file cannot be shown here." : "No lines changed."}
              </p>
            ) : (
              <CodeLines path={file.path} lines={lines} label="Diff" after={after} />
            )}
          </>
        ) : null}
      </details>
    </li>
  );
}

function Code({ detail }: { detail: PullDetailResponse }) {
  const { files, files_cut: cut, messages } = detail;
  const threads = useMemo(() => threadsOf(messages), [messages]);
  const byFile = useMemo(
    () =>
      new Map(
        (files ?? []).map((file) => [
          file.path,
          threads.filter(([{ code }]) => code?.path === file.path),
        ]),
      ),
    [files, threads],
  );
  const gone = threads.filter(([{ code }]) => code !== null && !byFile.has(code.path));
  if (files === null && threads.length === 0 && detail.pull.checked_at === null) return null;
  return (
    <section className="pull-code" aria-labelledby="pull-code-heading">
      <h2 id="pull-code-heading" className="feed-section-title">
        Code and comments
      </h2>
      {files === null ? (
        <p className="field-hint">The code could not be read from GitHub.</p>
      ) : (
        <ul className="changes-files pull-files" aria-label="Changed files">
          {files.map((file) => (
            <FileBox key={file.path} file={file} threads={byFile.get(file.path) ?? []} />
          ))}
        </ul>
      )}
      {cut ? <p className="field-hint">More files are on GitHub.</p> : null}
      {gone.length === 0 ? null : (
        <>
          {files === null ? null : <h3>On code that is no longer in it</h3>}
          {gone.map((thread) => (
            <div key={thread[0].id} className="pull-gone">
              <p className="changes-file-path">{thread[0].code?.path}</p>
              <ThreadBox thread={thread} withCode />
            </div>
          ))}
        </>
      )}
    </section>
  );
}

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
  const talk = messages.filter(({ code }) => code === null);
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
            <Link to="/picks/work">Pick {pull.item_key}</Link>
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
          {talk.length === 0 ? (
            <p className="page-lead">
              {pull.checked_at === null
                ? "Holt has not read it yet."
                : "Nobody has written anything yet."}
            </p>
          ) : (
            talk.map((message) => <Message key={message.id} message={message} />)
          )}
        </section>
        <Code detail={detail} />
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
