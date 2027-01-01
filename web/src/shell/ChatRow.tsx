/** What the lists of chats have in common: the mark before a title and the word behind it. */
import { Link } from "react-router-dom";
import type { NavSession } from "../components/PrimaryNav.js";
import { WorkSpinner } from "../components/RunningWork.js";
import type { ChatState } from "../components/session-status.js";

type Shown = Pick<ChatState, "state" | "label" | "kind"> & { runningWork?: boolean };

export function ChatMark({ state, kind, runningWork }: Shown) {
  if (runningWork === true) return <WorkSpinner />;
  return state === "ended" ? null : (
    <span className="shell-dot" data-kind={kind} aria-hidden="true" />
  );
}

/** Nothing for an ended chat. What an idle or ended one left running says more than its state. */
export function ChatTag({ state, label, kind, runningWork }: Shown) {
  const resting = state === "ready" || state === "ended";
  if (state === "ended" && runningWork !== true) return null;
  return (
    <>
      <span className="visually-hidden">, </span>
      <span className="shell-tag" data-kind={resting && runningWork === true ? "busy" : kind}>
        {resting && runningWork === true ? "Command running" : label}
      </span>
      {!resting && runningWork === true ? (
        <span className="visually-hidden">, command running</span>
      ) : null}
    </>
  );
}

export function ChatRow({
  session,
  current,
  onOpen,
}: {
  session: NavSession;
  current: boolean;
  onOpen?: () => void;
}) {
  return (
    <li>
      <Link
        to={session.to}
        className={`shell-row${current ? " active" : ""}`}
        aria-current={current ? "page" : undefined}
        title={session.title}
        onClick={() => onOpen?.()}
      >
        <ChatMark {...session} />
        <span className="shell-row-title">{session.title}</span>
        <ChatTag {...session} />
      </Link>
    </li>
  );
}
