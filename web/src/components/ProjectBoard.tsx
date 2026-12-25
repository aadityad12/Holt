/** The board of a project: what each of its chats works on, for a project with several. */
import type { BoardChat, BoardState, ProjectBoardResponse } from "@holt/shared";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchProjectBoard, UnauthorizedError } from "../api.js";
import { sessionWorkPath } from "../pick-helpers.js";
import "./other-chats.css";

const REFRESH_MS = 30_000;
const STATES: Readonly<Record<BoardState, string>> = {
  working: "Working",
  waiting: "Waiting for you",
  command_running: "Command running",
  idle: "Ready",
  paused: "Paused",
  resting: "Resting",
};

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

function BoardRow({ chat }: { chat: BoardChat }) {
  const more = chat.file_count - (chat.files?.length ?? 0);
  return (
    <li className="board-row">
      <div className="board-head">
        <Link to={sessionWorkPath({ id: chat.session_id, kind: "chat" })} className="board-title">
          {chat.title}
        </Link>
        <span className="board-state" data-state={chat.state}>
          {STATES[chat.state]}
        </span>
      </div>
      {chat.goal === null ? null : <p className="board-goal">{chat.goal}</p>}
      <p className="board-meta">
        {chat.branch === null ? null : (
          <span className="meta-part">
            Branch <code>{chat.branch}</code>
          </span>
        )}
        <span className="meta-part">
          {chat.files === null
            ? "Changed files not known"
            : chat.file_count === 0
              ? "No changed files"
              : `${count(chat.file_count, "changed file")}`}
        </span>
      </p>
      {chat.files === null || chat.files.length === 0 ? null : (
        <ul className="board-files">
          {chat.files.map((file) => (
            <li key={file}>
              <code>{file}</code>
            </li>
          ))}
          {more > 0 ? <li>and {more} more</li> : null}
        </ul>
      )}
      {chat.shared_files.length === 0 ? null : (
        <p className="board-shared">
          Another chat changed {chat.shared_files.length === 1 ? "this file" : "these files"} too:{" "}
          {chat.shared_files.map((file, i) => (
            <span key={file}>
              {i === 0 ? "" : ", "}
              <code>{file}</code>
            </span>
          ))}
        </p>
      )}
    </li>
  );
}

/** How often two chats changed one file, with and without knowing of each other. */
function Measure({ board }: { board: ProjectBoardResponse }) {
  const line = (label: string, { pairs, same_file: same }: { pairs: number; same_file: number }) =>
    pairs === 0
      ? null
      : `${label}, ${same} of ${count(pairs, "pair")} of chats changed the same file.`;
  const parts = [
    line("With messages between chats", board.with_messages),
    line("Without them", board.without_messages),
    board.messages_on ? null : "Messages between chats are turned off.",
    board.message_count === 0 ? null : `${count(board.message_count, "message")} so far.`,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : <p className="field-hint board-measure">{parts.join(" ")}</p>;
}

export function ProjectBoard({
  projectId,
  running,
  onUnauthorized,
}: {
  projectId: string;
  /** Changes when a chat of the project starts or ends. */
  running: string;
  onUnauthorized: () => void;
}) {
  const [board, setBoard] = useState<ProjectBoardResponse | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const load = () => {
      if (document.visibilityState === "hidden") return;
      void fetchProjectBoard(projectId, { signal: abort.signal }).then(
        (loaded) => {
          setBoard(loaded);
          setFailed(false);
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else setFailed(true);
        },
      );
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [projectId, running, onUnauthorized]);

  // One chat has nobody to work beside.
  if (!failed && (board === null || board.chats.length < 2)) return null;
  return (
    <section className="feed-section" aria-labelledby="project-board">
      <h2 id="project-board" className="feed-section-title">
        Who works on what
      </h2>
      {failed ? (
        <p className="error-text" role="alert">
          Unable to load what the chats work on.
        </p>
      ) : null}
      {board === null ? null : (
        <>
          <ul className="row-list board">
            {board.chats.map((chat) => (
              <BoardRow key={chat.session_id} chat={chat} />
            ))}
          </ul>
          <Measure board={board} />
        </>
      )}
    </section>
  );
}
