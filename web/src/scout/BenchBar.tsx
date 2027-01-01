/** The three views of a chat on a narrow screen: the conversation, the code and the issue. */
import type { ReactNode } from "react";
import { CodeIcon, IssueIcon, WorkIcon } from "../components/icons.js";
import { useKeyboardOpen } from "../phone.js";
import type { Pane } from "./layout.js";

export function BenchBar({
  view,
  empty,
  changed,
  asks,
  replied,
  review,
  onView,
}: {
  view: Pane;
  empty: boolean;
  /** How many files the chat has changed. */
  changed: number;
  /** The agent waits for an answer. */
  asks: boolean;
  /** It is the owner's turn on the pull request. */
  replied: boolean;
  /** The chat reviews a pull request. */
  review: boolean;
  onView: (view: Pane) => void;
}) {
  const typing = useKeyboardOpen();
  const item = (id: Pane, label: string, icon: ReactNode, mark: ReactNode) => (
    <button
      type="button"
      className="scout-bar-item"
      data-current={view === id}
      aria-pressed={view === id}
      onClick={() => onView(id)}
    >
      {icon}
      <span>{label}</span>
      {mark}
    </button>
  );
  const dot = (words: string) => (
    <span className="scout-bar-dot">
      <span className="visually-hidden">{words}</span>
    </span>
  );
  return (
    <div className="scout-bar" role="group" aria-label="View" data-away={typing}>
      {empty ? null : (
        <>
          {item("chat", "Chat", <WorkIcon />, asks ? dot("The agent waits for you") : null)}
          {item(
            "code",
            "Code",
            <CodeIcon />,
            changed === 0 ? null : (
              <span
                className="scout-bar-count"
                data-quiet="true"
                aria-label={changed === 1 ? "1 changed file" : `${changed} changed files`}
              >
                {changed}
              </span>
            ),
          )}
          {item(
            "issue",
            review ? "Pull request" : "Issue",
            <IssueIcon />,
            replied ? dot("The pull request waits for you") : null,
          )}
        </>
      )}
    </div>
  );
}
