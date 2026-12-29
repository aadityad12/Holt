/** Scout's pages on a phone or a narrow window: a bar at the bottom, in reach of a thumb. */
import type { PullsResponse, SessionDto } from "@holt/shared";
import type { ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import { InboxIcon, PicksIcon, PlusIcon, WorkIcon } from "../components/icons.js";
import { needsOwner } from "../components/SessionRow.js";
import { useKeyboardOpen } from "../phone.js";
import { isScoutChat } from "./repos.js";

export const REPLIES_PATH = "/picks/replies";
export const CHATS_PATH = "/picks/chats";

const PLACES: readonly {
  to: string;
  label: string;
  Icon: ComponentType;
  /** Pages that are reached from this one. */
  also?: RegExp;
}[] = [
  { to: "/picks", label: "Picks", Icon: PicksIcon },
  {
    to: REPLIES_PATH,
    label: "Replies",
    Icon: InboxIcon,
    also: /^\/picks\/(sent|merged|pull\/.*)$/,
  },
  { to: "/picks/new", label: "New chat", Icon: PlusIcon },
  { to: CHATS_PATH, label: "Chats", Icon: WorkIcon },
];

export function ScoutBar({
  sessions,
  pulls,
}: {
  sessions: readonly SessionDto[];
  pulls: PullsResponse | null;
}) {
  const { pathname } = useLocation();
  const typing = useKeyboardOpen();
  const waiting: Record<string, { count: number; words: string }> = {
    [REPLIES_PATH]: {
      count:
        pulls?.pulls.filter(({ state, turn }) => state === "open" && turn === "you").length ?? 0,
      words: "waiting for you",
    },
    [CHATS_PATH]: {
      count: sessions.filter((session) => isScoutChat(session) && needsOwner(session)).length,
      words: "waiting for you",
    },
  };
  return (
    <nav className="scout-bar" aria-label="OSS Scout" data-away={typing}>
      {PLACES.map(({ to, label, Icon, also }) => {
        const here = pathname === to || also?.test(pathname) === true;
        const mark = waiting[to];
        return (
          <Link
            key={to}
            to={to}
            className="scout-bar-item"
            data-current={here}
            aria-current={here ? "page" : undefined}
          >
            <Icon />
            <span>{label}</span>
            {mark === undefined || mark.count === 0 ? null : (
              <span className="scout-bar-count" aria-label={`${mark.count} ${mark.words}`}>
                {mark.count}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
